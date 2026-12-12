// 主/侧对等矩阵真实浏览器回归测试（真实 index.html + mock HTTP/WS + Headless Chromium CDP）。
// 严格使用 shell.js 生产挂载的主面板（main.conversation[data-pane-mode="main"]）与 session-tools 生产挂载的侧边面板，
// 以同一组 mock 线程在 PC（1280×860）与手机（390×844）双宽度下对主/侧运行相同场景并断言用户可见结果一致。
// 全量覆盖第 1–3 轮 26 个缺陷（含 4 个 P0 缺陷），作为 M1–M3 删旧代码前的核心安全网。
import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import crypto from "node:crypto";
import http from "node:http";
import { existsSync } from "node:fs";
import { serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";
import path from "node:path";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const assetRoot = path.join(repoRoot, "assets/harness");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

async function findChromiumExecutable() {
  return findHeadlessBrowserExecutable();
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", err => reject(err), { once: true });
    });
    this.ws.addEventListener("message", event => {
      const msg = JSON.parse(String(event.data));
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails;
        this.exceptions.push(d?.exception?.description || d?.text || "Runtime.exceptionThrown");
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: result => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: err => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      const text = result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Runtime error";
      throw new Error(`Browser eval failed: ${text}`);
    }
    return result.result?.value;
  }

  async clickSelector(selector) {
    const box = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const topEl = document.elementFromPoint(cx, cy);
      return {
        x: cx, y: cy, w: rect.width, h: rect.height,
        hitSelf: !!topEl && (topEl === el || el.contains(topEl)),
        topTag: topEl ? (topEl.tagName + "." + (topEl.className || "") + "#" + (topEl.id || "")) : ""
      };
    })()`);
    assert.ok(box && box.w > 0 && box.h > 0, `待点击元素不可见或不存在：${selector}`);
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, button: "none" });
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
    await new Promise(resolve => setTimeout(resolve, 40));
    return box;
  }

  async pressEscape() {
    await this.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await new Promise(resolve => setTimeout(resolve, 40));
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function launchHeadlessBrowser(exePath) {
  const launched = await launchHeadlessBrowserProcess({
    executablePath: exePath,
    prefix: "elves-pane-parity-",
    windowSize: "1280,860",
  });
  const cdp = new CdpClient(launched.pageWsUrl);
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
  } catch (err) {
    cdp.close();
    await launched.close();
    throw err;
  }

  return {
    cdp,
    async close() {
      cdp.close();
      await launched.close();
    },
  };
}

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function createWsFrameDecoder(onMessage) {
  let buf = Buffer.alloc(0);
  return chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
      buf = buf.subarray(offset + maskLen + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      if (opcode === 0x01) {
        try {
          onMessage(JSON.parse(payload.toString("utf8")));
        } catch {}
      }
    }
  };
}

const PARENT_ID = "thread-parent-parity";
const CLAUDE_PARENT_ID = "claude-22222222-3333-4444-5555-666666666666";
const CLAUDE_SUBAGENT_ID = "claude-agent-22222222-3333-4444-5555-666666666666-sub1";
const CODEX_PARITY_ID = "side-parity-codex";
const CLAUDE_PARITY_ID = "claude-11111111-2222-3333-4444-555555555555";
const EXPIRED_PARITY_ID = "side-parity-expired";
const REQUEST_PARITY_ID = "side-parity-requests";
const COMPACT_PARITY_ID = "side-parity-compact";
const NOGOAL_PARITY_ID = "side-parity-nogoal";
const OTHER_THREAD_ID = "thread-unrelated-parity";

function buildInitialThreads() {
  return new Map([
    [
      PARENT_ID,
      {
        id: PARENT_ID,
        title: "父主会话",
        backend: "codex",
        instanceId: "codex:local",
        cwd: "/workspace/parity",
        model: "gpt-5.4",
        reasoningEffort: "medium",
        status: { type: "idle" },
        hasUnreadTurn: false,
        readOnly: false,
        ephemeral: false,
        capabilities: { subagents: true, sideThreads: true, goalComposer: true, compact: true, messageEditHistory: true },
        turns: [
          {
            id: "parent-turn-1",
            status: "completed",
            items: [
              { id: "p-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "父会话起始消息" }] },
              { id: "p-a1", type: "agentMessage", status: "completed", text: "父会话初始正文" },
            ],
          },
        ],
      },
    ],
    [
      CODEX_PARITY_ID,
      {
        id: CODEX_PARITY_ID,
        title: "对等核心线程",
        viewKind: "side",
        parentThreadId: PARENT_ID,
        backend: "codex",
        instanceId: "codex:local",
        cwd: "/workspace/parity",
        model: "gpt-5.4",
        reasoningEffort: "medium",
        status: { type: "idle" },
        hasUnreadTurn: false,
        readOnly: false,
        ephemeral: false,
        sideHistoryVersion: 1,
        capabilities: { subagents: false, sideThreads: true, goalComposer: true, compact: true, queue: true },
        turns: [
          {
            id: "c-turn-1",
            status: "completed",
            items: [
              { id: "c-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "对等初始问题" }] },
              { id: "c-a1", type: "agentMessage", status: "completed", text: "保留基底消息" },
            ],
          },
        ],
      },
    ],
    [
      CLAUDE_PARITY_ID,
      {
        id: CLAUDE_PARITY_ID,
        title: "Claude 计划对等线程",
        viewKind: "side",
        parentThreadId: PARENT_ID,
        backend: "claude",
        instanceId: "claude:local",
        cwd: "/workspace/parity",
        model: "claude-sonnet-4-5",
        reasoningEffort: "medium",
        status: { type: "idle" },
        hasUnreadTurn: false,
        readOnly: false,
        ephemeral: false,
        sideHistoryVersion: 1,
        capabilities: { subagents: false, sideThreads: true, goalComposer: false, compact: true, queue: false },
        turns: [
          {
            id: "cl-turn-1",
            status: "completed",
            items: [
              { id: "cl-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "Claude 起始问题" }] },
              { id: "cl-a1", type: "agentMessage", status: "completed", text: "Claude 初始回复" },
            ],
          },
        ],
      },
    ],
    [
      CLAUDE_PARENT_ID,
      {
        id: CLAUDE_PARENT_ID,
        title: "Claude 父主会话",
        backend: "claude",
        instanceId: "claude:local",
        cwd: "/workspace/parity",
        model: "claude-sonnet-4-5",
        reasoningEffort: "medium",
        status: { type: "idle" },
        hasUnreadTurn: false,
        readOnly: false,
        ephemeral: false,
        capabilities: { subagents: true, sideThreads: false, goalComposer: false, compact: true, queue: false },
        turns: [
          {
            id: "clp-turn-1",
            status: "completed",
            items: [{ id: "clp-a1", type: "agentMessage", status: "completed", text: "Claude 父会话正文" }],
          },
        ],
      },
    ],
    [
      CLAUDE_SUBAGENT_ID,
      {
        id: CLAUDE_SUBAGENT_ID,
        title: "Claude 子代理计划线程",
        agentName: "Claude 子代理计划线程",
        viewKind: "subagent",
        parentThreadId: CLAUDE_PARENT_ID,
        backend: "claude",
        instanceId: "claude:local",
        cwd: "/workspace/parity",
        model: "claude-sonnet-4-5",
        reasoningEffort: "medium",
        status: { type: "idle" },
        hasUnreadTurn: false,
        readOnly: true,
        ephemeral: false,
        capabilities: { subagents: true, sideThreads: false },
        turns: [
          {
            id: "cl-turn-1",
            status: "completed",
            items: [
              { id: "cl-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "Claude 起始问题" }] },
              { id: "cl-a1", type: "agentMessage", status: "completed", text: "Claude 初始回复" },
            ],
          },
        ],
      },
    ],
    [
      EXPIRED_PARITY_ID,
      {
        id: EXPIRED_PARITY_ID,
        title: "已过期临时侧边",
        viewKind: "side",
        parentThreadId: PARENT_ID,
        backend: "codex",
        instanceId: "codex:local",
        cwd: "/workspace/parity",
        model: "gpt-5.4",
        reasoningEffort: "medium",
        status: { type: "idle" },
        hasUnreadTurn: false,
        readOnly: true,
        ephemeral: true,
        sideThreadExpired: true,
        sideHistoryVersion: 1,
        capabilities: { subagents: false, sideThreads: true },
        olderTurns: [
          {
            id: "exp-turn-0",
            status: "completed",
            items: [{ id: "exp-a0", type: "agentMessage", status: "completed", text: "更早分页旧消息" }],
          },
        ],
        turns: [
          {
            id: "exp-turn-1",
            status: "completed",
            items: [{ id: "exp-a1", type: "agentMessage", status: "completed", text: "过期前保留末轮消息" }],
          },
        ],
      },
    ],
    [
      REQUEST_PARITY_ID,
      {
        id: REQUEST_PARITY_ID,
        title: "审批请求对等线程",
        viewKind: "side",
        parentThreadId: PARENT_ID,
        backend: "codex",
        instanceId: "codex:local",
        cwd: "/workspace/parity",
        model: "gpt-5.4",
        reasoningEffort: "medium",
        status: { type: "active" },
        hasUnreadTurn: false,
        readOnly: false,
        ephemeral: false,
        sideHistoryVersion: 1,
        requestsKnown: false,
        requests: [
          { id: "req-done-p0", method: "item/commandExecution/requestApproval", params: { command: "echo done-p0" } },
          { id: "req-keep-p0", method: "item/commandExecution/requestApproval", params: { command: "echo keep-p0" } },
        ],
        capabilities: { subagents: false, sideThreads: true, goalComposer: true, compact: true },
        turns: [
          {
            id: "req-turn-1",
            status: "inProgress",
            items: [{ id: "req-a1", type: "agentMessage", status: "inProgress", text: "审批等待正文" }],
          },
        ],
      },
    ],
    [
      COMPACT_PARITY_ID,
      {
        id: COMPACT_PARITY_ID,
        title: "压缩锁定对等线程",
        viewKind: "side",
        parentThreadId: PARENT_ID,
        backend: "codex",
        instanceId: "codex:local",
        cwd: "/workspace/parity",
        model: "gpt-5.4",
        reasoningEffort: "medium",
        status: { type: "idle" },
        compaction: { state: "running", turnId: "cmp-turn-1", itemId: "cmp-item-1" },
        hasUnreadTurn: false,
        readOnly: false,
        ephemeral: false,
        sideHistoryVersion: 1,
        capabilities: { subagents: false, sideThreads: true, goalComposer: true, compact: true },
        turns: [
          {
            id: "cmp-turn-1",
            status: "completed",
            items: [{ id: "cmp-a1", type: "agentMessage", status: "completed", text: "压缩中基底消息" }],
          },
        ],
      },
    ],
    [
      NOGOAL_PARITY_ID,
      {
        id: NOGOAL_PARITY_ID,
        title: "禁目标对等线程",
        viewKind: "side",
        parentThreadId: PARENT_ID,
        backend: "codex",
        instanceId: "codex:local",
        cwd: "/workspace/parity",
        model: "gpt-5.4",
        reasoningEffort: "medium",
        status: { type: "idle" },
        hasUnreadTurn: false,
        readOnly: false,
        ephemeral: false,
        sideHistoryVersion: 1,
        capabilities: { subagents: false, sideThreads: true, goalComposer: false, compact: true },
        nativeCapabilities: { goal: false, compact: true },
        turns: [
          {
            id: "ng-turn-1",
            status: "completed",
            items: [{ id: "ng-a1", type: "agentMessage", status: "completed", text: "禁目标基底消息" }],
          },
        ],
      },
    ],
    [
      OTHER_THREAD_ID,
      {
        id: OTHER_THREAD_ID,
        title: "无关第三会话",
        backend: "codex",
        instanceId: "codex:local",
        cwd: "/workspace/parity",
        model: "gpt-5.4",
        reasoningEffort: "medium",
        status: { type: "idle" },
        hasUnreadTurn: false,
        readOnly: false,
        ephemeral: false,
        capabilities: { subagents: true, sideThreads: true },
        turns: [
          {
            id: "other-turn-1",
            status: "completed",
            items: [{ id: "other-a1", type: "agentMessage", status: "completed", text: "无关会话初始文本" }],
          },
        ],
      },
    ],
  ]);
}

async function startParityMockServer() {
  const wsClients = new Set();
  const apiLog = [];
  const state = {
    authenticated: true,
    deviceId: "parity-dev-1",
    compactionQueueSend: false,
    sessionPermissions: false,
    antigravitySessions: false,
    threads: buildInitialThreads(),
    onSendAction: null,
    onStopAction: null,
    onOptimizeAction: null,
    onReadHistory: null,
    onReadThread: null,
    onReadQueue: null,
    onReadSendState: null,
    onReceipt: null,
    onAction: null,
  };

  function resetThreads() {
    state.authenticated = true;
    state.compactionQueueSend = false;
    state.sessionPermissions = false;
    state.antigravitySessions = false;
    state.threads = buildInitialThreads();
    state.onSendAction = null;
    state.onStopAction = null;
    state.onOptimizeAction = null;
    state.onReadHistory = null;
    state.onReadThread = null;
    state.onReadQueue = null;
    state.onReadSendState = null;
    state.onReceipt = null;
    state.onAction = null;
    apiLog.length = 0;
  }

  function buildThreadView(entry) {
    const { turns: _t, olderTurns: _o, transcriptEvents: _te, ...rest } = entry;
    return { ...rest };
  }

  function pushEvent(event) {
    const frame = encodeWsTextFrame(JSON.stringify(event));
    for (const sock of [...wsClients]) {
      try {
        sock.write(frame);
      } catch {
        wsClients.delete(sock);
      }
    }
  }

  async function handleApi(pathname, body, headers = {}) {
    apiLog.push({ path: pathname, body, time: Date.now() });
    if (pathname === "/api/session") {
      if (!state.authenticated) {
        return { status: 200, body: { authenticated: false } };
      }
      return {
        status: 200,
        body: {
          authenticated: true,
          readOnly: false,
          serviceConnected: true,
          allowApprovals: true,
          claudeAllowApprovals: true,
          device: { id: state.deviceId, createdAtMs: 1700000000000 },
          capabilities: {
            serviceSideThreads: true,
            serviceSubagents: true,
            workspaceFilePreview: true,
            workspaceChangesLive: true,
            queueSendRecovery: true,
            imageInput: true,
            sendText: true,
            promptOptimization: true,
            promptOptimizationSettings: false,
            claudeSessions: true,
            antigravitySessions: state.antigravitySessions === true,
            scheduledMessages: true,
            goalComposer: true,
            claudeSubscriptionUsage: true,
            compactionQueueSend: state.compactionQueueSend,
            sessionPermissions: state.sessionPermissions,
          },
        },
      };
    }
    if (pathname === "/api/logout") {
      state.authenticated = false;
      return { status: 200, body: { ok: true } };
    }
    if (pathname === "/api/channels") {
      return { status: 200, body: { serverId: "parity-srv-1", channels: [] } };
    }
    if (pathname === "/api/settings/shared") {
      return { status: 200, body: { epoch: 1, settings: {} } };
    }
    if (pathname === "/api/settings/environments") {
      return {
        status: 200,
        body: {
          types: [
            { id: "codex", label: "Codex" },
            { id: "claude", label: "Claude" },
            ...(state.antigravitySessions ? [{ id: "antigravity", label: "Antigravity" }] : []),
          ],
          instances: [
            { id: "codex:local", backend: "codex", label: "Codex", ready: true, legacyDefault: true },
            { id: "claude:local", backend: "claude", label: "Claude", ready: true },
            ...(state.antigravitySessions ? [{ id: "antigravity:local", backend: "antigravity", label: "Antigravity", ready: true }] : []),
          ],
        },
      };
    }
    if (pathname === "/api/read/sidebar") {
      const recent = [...state.threads.values()]
        .filter(t => t.viewKind !== "side")
        .map((t, i) => ({
          id: t.id,
          title: t.title,
          backend: t.backend,
          instanceId: t.instanceId,
          cwd: t.cwd,
          updatedAt: 5000 - i * 100,
          status: t.status,
        }));
      return {
        status: 200,
        body: {
          preferences: { mode: "list", sort: "updated_at" },
          projects: [{ id: "proj-parity", name: "parity", path: "/workspace/parity", threads: [] }],
          pinnedThreads: [],
          recent,
          hasMoreRecent: false,
          unreadSideThreads: [],
        },
      };
    }
    if (pathname === "/api/read/relatedThreads") {
      const subagents =
        body.threadId === CLAUDE_PARENT_ID
          ? [
              {
                id: CLAUDE_SUBAGENT_ID,
                name: "Claude 子代理计划线程",
                title: "Claude 子代理计划线程",
                parentThreadId: CLAUDE_PARENT_ID,
                status: { type: "idle" },
              },
            ]
          : [...state.threads.values()]
              .filter(t => t.viewKind === "subagent" && t.parentThreadId === body.threadId && t.status?.type === "active")
              .map(t => ({ id: t.id, name: t.agentName || t.title, title: t.title, parentThreadId: t.parentThreadId, status: t.status }));
      const completedSubagents = [...state.threads.values()]
        .filter(
          t =>
            t.viewKind === "subagent" && t.parentThreadId === body.threadId && t.id !== CLAUDE_SUBAGENT_ID && t.status?.type !== "active",
        )
        .map(t => ({ id: t.id, name: t.agentName || t.title, title: t.title, parentThreadId: t.parentThreadId, status: t.status }));
      const sideThreads =
        body.threadId === PARENT_ID
          ? [...state.threads.values()]
              .filter(t => t.viewKind === "side")
              .map(t => ({
                id: t.id,
                title: t.title,
                parentThreadId: PARENT_ID,
                ephemeral: t.ephemeral === true,
                sideThreadClosed: t.sideThreadClosed === true,
                sideThreadExpired: t.sideThreadExpired === true,
                status: t.status,
                hasUnreadTurn: t.hasUnreadTurn === true,
              }))
          : [];
      return {
        status: 200,
        body: {
          ok: true,
          threadId: body.threadId,
          subagents,
          completedSubagents,
          completedSubagentCount: completedSubagents.length,
          subagentsComplete: true,
          sideThreadsComplete: true,
          canCreateSideThread: body.threadId === PARENT_ID,
          sideThreads,
        },
      };
    }
    if (pathname === "/api/read/thread") {
      if (typeof state.onReadThread === "function") {
        const custom = await state.onReadThread(body);
        if (custom) return custom;
      }
      const entry = state.threads.get(body.threadId);
      if (!entry) return { status: 404, body: { message: `unknown thread: ${body.threadId}` } };
      return { status: 200, body: { thread: buildThreadView(entry) } };
    }
    if (pathname === "/api/read/history") {
      if (typeof state.onReadHistory === "function") {
        const custom = await state.onReadHistory(body);
        if (custom) return custom;
      }
      const entry = state.threads.get(body.threadId);
      if (!entry) return { status: 404, body: { message: `unknown thread: ${body.threadId}` } };
      if (body.cursor && Array.isArray(entry.olderTurns)) {
        return {
          status: 200,
          body: {
            threadId: body.threadId,
            data: [...entry.olderTurns].reverse(),
            turnIds: [...entry.olderTurns.map(t => t.id), ...entry.turns.map(t => t.id)],
            nextCursor: null,
            ...(entry.sideHistoryVersion === 1 ? { sideHistoryVersion: 1 } : {}),
            ephemeral: entry.ephemeral === true,
            ...(entry.sideThreadExpired ? { expired: true } : {}),
          },
        };
      }
      const hasOlder = Array.isArray(entry.olderTurns) && entry.olderTurns.length > 0;
      const allTurnIds = hasOlder ? [...entry.olderTurns.map(t => t.id), ...entry.turns.map(t => t.id)] : entry.turns.map(t => t.id);
      return {
        status: 200,
        body: {
          threadId: body.threadId,
          data: [...entry.turns].reverse(),
          turnIds: allTurnIds,
          nextCursor: hasOlder ? "older-page-1" : null,
          ...(Array.isArray(entry.transcriptEvents) ? { transcriptEvents: entry.transcriptEvents } : {}),
          ...(entry.sideHistoryVersion === 1 ? { sideHistoryVersion: 1 } : {}),
          ephemeral: entry.ephemeral === true,
          ...(entry.sideThreadExpired ? { expired: true } : {}),
        },
      };
    }
    if (pathname === "/api/read/queue") {
      if (typeof state.onReadQueue === "function") {
        const custom = await state.onReadQueue(body);
        if (custom) return custom;
      }
      const entry = state.threads.get(body.threadId);
      if (!entry) return { status: 404, body: { message: `unknown thread: ${body.threadId}` } };
      return {
        status: 200,
        body: {
          ok: true,
          threadId: body.threadId,
          queuedMessages: Array.isArray(entry.queuedMessages) ? entry.queuedMessages : [],
          queuedEdits: Array.isArray(entry.queuedEdits) ? entry.queuedEdits : [],
          ...(typeof entry.queueEpoch === "string" ? { queueEpoch: entry.queueEpoch } : {}),
          ...(Number.isSafeInteger(entry.queueRevision) ? { queueRevision: entry.queueRevision } : {}),
        },
      };
    }
    if (pathname === "/api/read/sendState") {
      if (typeof state.onReadSendState === "function") {
        const custom = await state.onReadSendState(body);
        if (custom) return custom;
      }
      return {
        status: 200,
        body: {
          ok: true,
          threadId: body.threadId,
          clientUserMessageId: body.clientUserMessageId,
          confirmed: false,
          deliveryState: "unknown",
        },
      };
    }
    if (pathname === "/api/read/models") {
      return {
        status: 200,
        body: {
          data: [
            {
              model: "gpt-5.4",
              displayName: "GPT-5.4",
              defaultReasoningEffort: "medium",
              supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
            },
            {
              model: "gpt-5.4-mini",
              displayName: "GPT-5.4 Mini",
              defaultReasoningEffort: "medium",
              supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
            },
            {
              model: "claude-sonnet-4-5",
              displayName: "Claude Sonnet 4.5",
              defaultReasoningEffort: "medium",
              supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
            },
          ],
          defaultModel: "gpt-5.4",
          defaultReasoningEffort: "medium",
          catalogComplete: true,
        },
      };
    }
    if (pathname === "/api/read/claudeUsage") {
      const now = Date.now();
      return {
        status: 200,
        body: {
          ok: true,
          backend: body?.backend || "claude",
          instanceId: body?.instanceId || "claude:local",
          usage: {
            source: "claude-native-usage",
            observedAtMs: now,
            hostLocal: true,
            subscriptionType: "Max",
            fiveHour: { usedPercentage: 20, resetsAt: new Date(now + 3600_000).toISOString() },
            sevenDay: { usedPercentage: 35, resetsAt: new Date(now + 86400_000).toISOString() },
          },
        },
      };
    }
    if (pathname === "/api/read/scheduledMessages") {
      return { status: 200, body: { ok: true, messages: [], revision: 1, summary: null } };
    }
    if (pathname === "/api/read/skills") {
      return {
        status: 200,
        body: {
          skills: [{ name: "demo-skill", description: "示例技能", path: "/skills/demo" }],
        },
      };
    }
    if (pathname === "/api/read/backgroundTasks") return { status: 200, body: { items: [], supported: true } };
    if (pathname === "/api/workspace/changes") {
      return {
        status: 200,
        body: { ok: true, root: "/workspace/parity", revision: "a".repeat(64), truncated: false, files: [] },
      };
    }
    if (pathname === "/api/workspace/files") {
      return {
        status: 200,
        body: {
          ok: true,
          root: "/workspace/parity",
          path: body.path || "",
          revision: "b".repeat(64),
          truncated: false,
          files: [{ name: "demo.js", path: "src/demo.js", kind: "file", size: 32 }],
        },
      };
    }
    if (pathname === "/api/workspace/file" || pathname === "/api/workspace/preview") {
      return {
        status: 200,
        body: {
          ok: true,
          root: "/workspace/parity",
          path: body.path || "src/demo.js",
          revision: "c".repeat(64),
          fileVersion: "d".repeat(64),
          kind: "text",
          text: "export const demo = 1;\n",
          size: 23,
          truncated: false,
        },
      };
    }
    if (pathname === "/api/action/optimizePrompt") {
      const requestId = headers["idempotency-key"] || `opt-${Date.now()}`;
      if (typeof state.onOptimizeAction === "function") {
        return await state.onOptimizeAction(body, requestId);
      }
      return {
        status: 200,
        body: {
          requestId,
          state: "completed",
          result: { ok: true, state: "completed", text: `已优化：${body.input || ""}`, totalTokens: 36 },
        },
      };
    }
    if (pathname === "/api/action/interrupt" || pathname === "/api/action/stop") {
      const requestId = headers["idempotency-key"] || `stop-${Date.now()}`;
      if (typeof state.onStopAction === "function") return await state.onStopAction(body, requestId);
      return { status: 200, body: { requestId, state: "completed", result: { ok: true } } };
    }
    if (pathname === "/api/action/send") {
      const requestId = headers["idempotency-key"] || `send-${Date.now()}`;
      if (typeof state.onSendAction === "function") return await state.onSendAction(body, requestId);
      const turnId = `turn-sent-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
      const entry = state.threads.get(body.threadId);
      if (entry) {
        entry.turns.push({
          id: turnId,
          status: "completed",
          items: [
            {
              id: `native-${body.clientUserMessageId || turnId}`,
              type: "userMessage",
              ...(body.clientUserMessageId ? { clientUserMessageId: body.clientUserMessageId } : {}),
              content: [{ type: "text", text: body.prompt || "" }],
            },
          ],
        });
      }
      return {
        status: 200,
        body: {
          requestId,
          state: "completed",
          result: {
            ok: true,
            threadId: body.threadId,
            turnId,
            ...(body.clientUserMessageId ? { clientUserMessageId: body.clientUserMessageId } : {}),
            deliveryState: "accepted",
          },
        },
      };
    }
    if (pathname.startsWith("/api/receipts/")) {
      const requestId = pathname.slice("/api/receipts/".length);
      if (typeof state.onReceipt === "function") {
        const custom = await state.onReceipt(requestId, body, headers);
        if (custom) return custom;
      }
      return { status: 200, body: { id: requestId, requestId, state: "completed", result: { ok: true } } };
    }
    if (pathname.startsWith("/api/action/")) {
      const requestId = headers["idempotency-key"] || `act-${Date.now()}`;
      if (typeof state.onAction === "function") {
        const custom = await state.onAction(pathname.slice("/api/action/".length), body, requestId, headers);
        if (custom) return custom;
      }
      return { status: 200, body: { requestId, state: "completed", result: { ok: true } } };
    }
    return { status: 200, body: { ok: true } };
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname.startsWith("/api/")) {
      let bodyText = "";
      for await (const chunk of req) bodyText += chunk.toString("utf8");
      const body = bodyText ? JSON.parse(bodyText) : {};
      const reply = await handleApi(reqUrl.pathname, body, req.headers || {});
      res.writeHead(reply.status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(reply.body));
      return;
    }
    await serveHarnessStaticAsset(res, reqUrl.pathname, {
      assetRoot,
      mimeTypes: MIME_TYPES,
      defaultIndex: true,
      notFoundBody: "Not found",
    });
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    wsClients.add(socket);
    const decode = createWsFrameDecoder(async msg => {
      if (msg?.type === "rpc" && typeof msg.id === "string" && typeof msg.action === "string") {
        const apiPath = msg.action.includes("/") ? `/api/${msg.action}` : `/api/read/${msg.action}`;
        const reply = await handleApi(apiPath, msg.payload || {});
        if (wsClients.has(socket)) {
          try {
            socket.write(
              encodeWsTextFrame(
                JSON.stringify({
                  method: "remote/rpcResult",
                  id: msg.id,
                  status: reply.status,
                  body: reply.body,
                }),
              ),
            );
          } catch {}
        }
      }
    });
    socket.on("data", decode);
    socket.on("close", () => wsClients.delete(socket));
    socket.on("error", () => wsClients.delete(socket));
    try {
      socket.write(encodeWsTextFrame(JSON.stringify({ method: "remote/connected", params: { serverId: "parity-srv-1" } })));
    } catch {}
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    origin: `http://127.0.0.1:${port}`,
    state,
    apiLog,
    resetThreads,
    pushEvent,
    closeAllWs() {
      for (const sock of [...wsClients]) {
        try {
          sock.destroy();
        } catch {}
      }
      wsClients.clear();
    },
  };
}

// 目标定义：同一 mock 线程分别在 PC 主面板、PC 侧边面板、手机主会话、手机侧边整页四象限中执行完全相同的用户行为断言。
const MATRIX_TARGETS = [
  { id: "pc-main", label: "PC主面板(1280×860)", width: 1280, height: 860, mobile: false, mode: "main" },
  { id: "pc-side", label: "PC侧边面板(1280×860)", width: 1280, height: 860, mobile: false, mode: "side" },
  { id: "mobile-main", label: "手机主面板(390×844)", width: 390, height: 844, mobile: true, mode: "main" },
  { id: "mobile-side", label: "手机侧边整页(390×844)", width: 390, height: 844, mobile: true, mode: "mobile-side" },
];

function createPageHelpers(cdp, mock) {
  async function waitFor(expr, timeoutMs = 7000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await cdp.eval(expr);
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const diag = await cdp
      .eval(`(async () => {
      const reg = await import("/core/pane-registry.js");
      const mp = reg.getMainConversationPane();
      return {
        hash: location.hash,
        mainDataset: { ...(document.querySelector("main.conversation")?.dataset || {}) },
        mainText: (document.querySelector("main.conversation .messages")?.textContent || "").slice(0, 220),
        sidePanes: [...document.querySelectorAll(".workspace-reader [data-pane-mode]")].map(n => ({
          mode: n.dataset.paneMode,
          tid: n.dataset.threadId,
          text: (n.querySelector(".messages")?.textContent || n.textContent || "").slice(0, 180)
        })),
        dockHidden: document.querySelector(".workspace-reader")?.hidden ?? null,
        backHidden: document.getElementById("related-session-back")?.hidden ?? null,
        notice: [...document.querySelectorAll("#notice, .notice, [role='alert']")].map(n => n.textContent.trim()).filter(Boolean),
        activeTag: document.activeElement ? (document.activeElement.tagName + "." + (document.activeElement.className || "") + "#" + (document.activeElement.id || "")) : null,
        hasFocus: document.hasFocus?.() ?? null,
        coarsePointer: matchMedia("(hover: none) and (pointer: coarse)").matches,
        promptDisabled: document.querySelector("main.conversation .prompt-editor")?.disabled ?? null,
        mainDiag: mp?.getDiagnostics?.() || null,
      };
    })()`)
      .catch(() => null);
    throw new Error(
      `等待页面条件超时：${expr}\ndiag=${JSON.stringify(diag)}\nexceptions=${JSON.stringify(cdp.exceptions)}\napiTail=${JSON.stringify(mock.apiLog.slice(-10))}`,
    );
  }

  async function bootPage(target) {
    cdp.exceptions.length = 0;
    // 在重新加载 index.html 前先清理同源存储，避免上一个子用例的 pending 回执或会话草稿污染冷启动
    await cdp.eval(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} })()`).catch(() => {});
    await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: target.width,
      height: target.height,
      deviceScaleFactor: target.mobile ? 2 : 1,
      mobile: target.mobile,
    });
    if (!target.mobile) {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
    }
    await cdp.send("Page.bringToFront").catch(() => {});
    await cdp.send("Page.navigate", { url: `${mock.origin}/index.html` });
    await waitFor(`(() => {
      const main = document.querySelector("main.conversation");
      return main && main.dataset.paneMode === "main" && !!main.dataset.paneId;
    })()`);
    // 确认 WebSocket 已连上（connected===true）且侧栏列表加载就绪，避免推送首条 WS 事件时尚未建连
    await waitFor(`(async () => {
      const st = await import("/core/state.js");
      return st.getConnected() === true && document.querySelectorAll("#sidebar-content .thread-row").length >= 1;
    })()`);
  }

  // 返回指定 target 挂载 threadId 后的统一 DOM 选择器根，屏蔽主/侧容器差异，确保同一套行为断言严格复用。
  async function openThreadInTarget(target, threadId, expectedText = "") {
    if (target.mode === "main") {
      await cdp.eval(`window.location.hash = ${JSON.stringify(`thread=${threadId}`)};`);
      const rootSel = `main.conversation[data-pane-mode="main"][data-thread-id=${JSON.stringify(threadId)}]`;
      await waitFor(`(() => {
        const root = document.querySelector(${JSON.stringify(rootSel)});
        if (!root || document.querySelector(".workspace")?.inert) return false;
        const msg = root.querySelector(".messages")?.textContent || "";
        return !${JSON.stringify(expectedText)} || msg.includes(${JSON.stringify(expectedText)});
      })()`);
      return rootSel;
    }

    // PC-Side 或 Mobile-Side：先在生产主面板进入父主会话，再通过真实 #open-session-tools 菜单打开目标侧边/关联线程
    const entry = mock.state.threads.get(threadId);
    const isSubagent = entry?.viewKind === "subagent";
    const parentId = isSubagent ? entry.parentThreadId || CLAUDE_PARENT_ID : PARENT_ID;
    const parentExpected = isSubagent ? "Claude 父会话正文" : "父会话初始正文";
    const menuPrefix = isSubagent ? "subagent" : "side";
    await cdp.eval(`window.location.hash = ${JSON.stringify(`thread=${parentId}`)};`);
    await waitFor(`(() => {
      const main = document.querySelector("main.conversation");
      return main?.dataset.threadId === ${JSON.stringify(parentId)}
        && (main.querySelector(".messages")?.textContent || "").includes(${JSON.stringify(parentExpected)})
        && !document.querySelector(".workspace")?.inert;
    })()`);
    await cdp.eval(`import("/features/shell-state.js").then(m => m.sessionMenu?.close?.(false, true))`).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 60));
    await cdp.clickSelector("#open-session-tools");
    const menuBtnSel = `.session-related-menu button[data-menu-key=${JSON.stringify(`${menuPrefix}:${threadId}`)}]`;
    await waitFor(`(() => {
      const layer = document.querySelector(".session-related-menu-layer");
      const btn = document.querySelector(${JSON.stringify(menuBtnSel)});
      if (!layer || layer.hidden || !btn) return false;
      const r = btn.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    })()`);
    await new Promise(resolve => setTimeout(resolve, 120));
    const clickInfo = await cdp.clickSelector(menuBtnSel);
    if (!clickInfo.hitSelf) {
      // 若移动端浮层位置偏移导致点击被遮挡，记录详情并回退直接触发按钮点击以便定位
      throw new Error(`菜单按钮被遮挡：${menuBtnSel} -> top=${clickInfo.topTag}`);
    }

    if (target.mode === "side") {
      const rootSel = `.workspace-reader [data-pane-mode="side"][data-thread-id=${JSON.stringify(threadId)}]`;
      await waitFor(`(() => {
        const root = document.querySelector(${JSON.stringify(rootSel)});
        if (!root || document.querySelector(".workspace")?.inert) return false;
        const msg = root.querySelector(".messages")?.textContent || "";
        return !${JSON.stringify(expectedText)} || msg.includes(${JSON.stringify(expectedText)});
      })()`);
      // 收起会话菜单浮层，避免遮挡后续输入区点击
      await cdp.eval(`import("/features/shell-state.js").then(m => m.sessionMenu?.close?.(false, true))`).catch(() => {});
      await waitFor(`!document.querySelector(".workspace")?.inert`);
      return rootSel;
    }

    // mobile-side：整页导航至该侧边线程，验证 #related-session-back 可见且不启用 PC 右侧分栏
    const rootSel = `main.conversation[data-pane-mode="main"][data-thread-id=${JSON.stringify(threadId)}]`;
    await waitFor(`(() => {
      const root = document.querySelector(${JSON.stringify(rootSel)});
      const back = document.getElementById("related-session-back");
      const dockOpen = !!document.querySelector(".workspace-reader:not([hidden])");
      if (!root || back?.hidden !== false || dockOpen) return false;
      const msg = root.querySelector(".messages")?.textContent || "";
      return !${JSON.stringify(expectedText)} || msg.includes(${JSON.stringify(expectedText)});
    })()`);
    await waitFor(`!document.querySelector(".workspace")?.inert`);
    await cdp.eval(`import("/features/shell-state.js").then(m => m.sessionMenu?.close?.(false, true))`).catch(() => {});
    return rootSel;
  }

  async function setPromptText(rootSel, text) {
    await cdp.eval(`(() => {
      const root = document.querySelector(${JSON.stringify(rootSel)});
      const p = root?.querySelector(".prompt-editor");
      if (!p) throw new Error("missing .prompt-editor in " + ${JSON.stringify(rootSel)});
      p.focus();
      p.value = ${JSON.stringify(text)};
      p.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  }

  async function attachTinyImageToPane(rootSel, filename = "parity-test.png") {
    await cdp.eval(`(() => {
      const root = document.querySelector(${JSON.stringify(rootSel)});
      const input = root?.querySelector('input[type="file"]');
      if (!input) throw new Error("missing file input in " + ${JSON.stringify(rootSel)});
      const raw = atob(${JSON.stringify(TINY_PNG_BASE64)});
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      const file = new File([bytes], ${JSON.stringify(filename)}, { type: "image/png" });
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await waitFor(
      `(document.querySelector(${JSON.stringify(rootSel)})?.querySelectorAll(".composer-attachment, .attachment-item, figure img").length || 0) >= 1`,
    );
  }

  return { waitFor, bootPage, openThreadInTarget, setPromptText, attachTinyImageToPane };
}

test("主/侧对等矩阵（真实 index.html + PC/手机双宽度）：全量覆盖第 1–3 轮 26 个缺陷及 4 个 P0 场景", async t => {
  const exePath = await findChromiumExecutable();
  if (!exePath) {
    assert.fail("受阻：当前环境未检测到 Chrome/Edge 可执行文件，无法执行真实浏览器对等矩阵");
  }

  let mock = null;
  let browser = null;
  try {
    mock = await startParityMockServer();
    browser = await launchHeadlessBrowser(exePath);
    const { cdp } = browser;
    const h = createPageHelpers(cdp, mock);

    const onlyTag = process.env.ELVES_PARITY_ONLY || "";
    const shouldRun = tag => !onlyTag || onlyTag === tag;
    // =========================================================================
    // [P0-1 / R1-BUG1] Claude 会话级 sessionPlan 不被后续单源同步 / 状态事件回滚
    // =========================================================================
    if (shouldRun("P0-1"))
      await t.test("[P0-1][R1-BUG1] Claude 会话级计划在后续轮次与状态同步后保持可见不回滚（主/侧 × PC/手机）", async () => {
        for (const target of MATRIX_TARGETS) {
          mock.resetThreads();
          await h.bootPage(target);
          // 手机关联整页按产品规则仅允许 Claude 子代理（非 Codex 临时侧边）；PC 侧边与其他三象限复用同一 Claude 计划断言
          const claudeTid = target.mode === "mobile-side" ? CLAUDE_SUBAGENT_ID : CLAUDE_PARITY_ID;
          const rootSel = await h.openThreadInTarget(target, claudeTid, "Claude 初始回复");

          // 1) 在首轮上推送 turn/plan/updated 写入会话级 sessionPlan
          mock.pushEvent({
            method: "turn/plan/updated",
            params: {
              threadId: claudeTid,
              turnId: "cl-turn-1",
              plan: [{ step: "步骤P0：单源计划不回滚", status: "inProgress" }],
            },
          });
          await h.waitFor(
            `(document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "").includes("步骤P0：单源计划不回滚")`,
          );

          // 2) 启动新轮次 cl-turn-2（自身无 turn.plan），推送 idle 状态触发真实 reloadThread -> /api/read/thread -> 单源同步
          const readThreadCountBefore = mock.apiLog.filter(x => x.path === "/api/read/thread" && x.body?.threadId === claudeTid).length;
          mock.state.threads.get(claudeTid).turns.push({
            id: "cl-turn-2",
            status: "inProgress",
            items: [{ id: "cl-a2", type: "agentMessage", status: "inProgress", text: "" }],
          });
          mock.pushEvent({
            method: "turn/started",
            params: { threadId: claudeTid, turn: { id: "cl-turn-2", status: "inProgress", items: [] } },
          });
          mock.pushEvent({ method: "thread/status/changed", params: { threadId: claudeTid, status: { type: "idle" } } });
          // 等待 reloadThread 真正完成至少一次 /api/read/thread（覆盖单源状态同步路径）
          const reloadDeadline = Date.now() + 4000;
          let reloadedAfterIdle = false;
          while (Date.now() < reloadDeadline) {
            const cnt = mock.apiLog.filter(x => x.path === "/api/read/thread" && x.body?.threadId === claudeTid).length;
            if (cnt > readThreadCountBefore) {
              reloadedAfterIdle = true;
              break;
            }
            await new Promise(resolve => setTimeout(resolve, 40));
          }
          assert.equal(reloadedAfterIdle, true, `[${target.label}][P0-1] 空闲状态事件后必须真正触发 /api/read/thread 重读`);
          await new Promise(resolve => setTimeout(resolve, 120));
          // 3) 推送二轮流式增量触发正文重绘，校验 sessionPlan 仍持续展示、未被单源同步回滚清空
          mock.state.threads.get(claudeTid).turns[1] = {
            id: "cl-turn-2",
            status: "completed",
            items: [{ id: "cl-a2", type: "agentMessage", status: "completed", text: "二轮跟进回复" }],
          };
          mock.pushEvent({
            method: "item/started",
            params: {
              threadId: claudeTid,
              turnId: "cl-turn-2",
              item: { id: "cl-a2", type: "agentMessage", status: "inProgress", text: "" },
            },
          });
          mock.pushEvent({
            method: "item/agentMessage/delta",
            params: { threadId: claudeTid, turnId: "cl-turn-2", itemId: "cl-a2", delta: "二轮跟进回复" },
          });
          mock.pushEvent({
            method: "item/completed",
            params: {
              threadId: claudeTid,
              turnId: "cl-turn-2",
              item: { id: "cl-a2", type: "agentMessage", status: "completed", text: "二轮跟进回复" },
            },
          });
          mock.pushEvent({ method: "turn/completed", params: { threadId: claudeTid, turn: { id: "cl-turn-2", status: "completed" } } });

          await h.waitFor(
            `(document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "").includes("二轮跟进回复")`,
          );
          await new Promise(resolve => setTimeout(resolve, 120));
          // Claude 会话级 sessionPlan 必须随最新轮次（cl-turn-2）迁移渲染在最后一个 .turn 内；
          // 若单源状态同步把 sessionPlan 回滚为 null，末轮将丢失 .turn-plan。
          const lastTurnPlan = await cdp.eval(`(() => {
          const turns = [...document.querySelectorAll(${JSON.stringify(`${rootSel} .messages .turn`)})];
          const last = turns.at(-1);
          return {
            turnCount: turns.length,
            lastText: last?.textContent || "",
            lastPlanText: last?.querySelector(".turn-plan")?.textContent || ""
          };
        })()`);
          assert.ok(lastTurnPlan.lastText.includes("二轮跟进回复"), `[${target.label}] 末轮必须包含二轮跟进回复`);
          assert.ok(
            lastTurnPlan.lastPlanText.includes("步骤P0：单源计划不回滚"),
            `[${target.label}] 末轮 sessionPlan 不得被后续单源同步或状态事件回滚消失，实得：${JSON.stringify(lastTurnPlan)}`,
          );
          assert.equal(cdp.exceptions.length, 0, `[${target.label}] 不得有未捕获异常：${cdp.exceptions.join(" | ")}`);
        }
      });

    // =========================================================================
    // [P0-2 / R2-BUG01] editingMessage===null 且事件缺失 params.threadId 时零崩溃且后续流正常
    // =========================================================================
    if (shouldRun("P0-2"))
      await t.test("[P0-2][R2-BUG01] 缺失 threadId 的 turn/started 事件零崩溃且后续流正常（主/侧 × PC/手机）", async () => {
        for (const target of MATRIX_TARGETS) {
          mock.resetThreads();
          await h.bootPage(target);
          const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");

          // 1) 推送缺 params.threadId、改带 params.conversationId 的真实 turn/started 事件（此时 editingMessage === null）：
          // 若缺少 R2-BUG01 守卫，events.js 在入口处会因 undefined === undefined 解引用 editingMessage.submitting 抛 TypeError 导致整条事件被丢弃。
          mock.pushEvent({
            method: "turn/started",
            params: {
              conversationId: CODEX_PARITY_ID,
              turn: {
                id: "p02-conv-turn",
                status: "inProgress",
                items: [{ id: "p02-conv-a1", type: "agentMessage", status: "completed", text: "无threadId有conversationId正文" }],
              },
            },
          });
          await h.waitFor(
            `(document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "").includes("无threadId有conversationId正文")`,
          );

          // 2) 推送彻底缺失 threadId 与 conversationId 的孤儿事件后再推正常流式增量，确认管线零崩溃
          mock.pushEvent({
            method: "turn/started",
            params: { turn: { id: "orphan-no-tid", status: "inProgress", items: [] } },
          });
          await new Promise(resolve => setTimeout(resolve, 60));

          mock.pushEvent({
            method: "turn/started",
            params: { threadId: CODEX_PARITY_ID, turn: { id: "p02-turn", status: "inProgress", items: [] } },
          });
          mock.pushEvent({
            method: "item/started",
            params: {
              threadId: CODEX_PARITY_ID,
              turnId: "p02-turn",
              item: { id: "p02-a1", type: "agentMessage", status: "inProgress", text: "" },
            },
          });
          mock.pushEvent({
            method: "item/agentMessage/delta",
            params: { threadId: CODEX_PARITY_ID, turnId: "p02-turn", itemId: "p02-a1", delta: "崩溃免疫流式正文" },
          });
          mock.pushEvent({
            method: "item/completed",
            params: {
              threadId: CODEX_PARITY_ID,
              turnId: "p02-turn",
              item: { id: "p02-a1", type: "agentMessage", status: "completed", text: "崩溃免疫流式正文" },
            },
          });
          mock.pushEvent({
            method: "turn/completed",
            params: { threadId: CODEX_PARITY_ID, turn: { id: "p02-turn", status: "completed" } },
          });

          await h.waitFor(
            `(document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "").includes("崩溃免疫流式正文")`,
          );
          assert.equal(cdp.exceptions.length, 0, `[${target.label}] 缺失 threadId 事件不得抛出 TypeError：${cdp.exceptions.join(" | ")}`);
        }
      });

    // =========================================================================
    // [P0-3 / R2-BUG02] 共享 liveStore 线程流式增量严格单次追加（杜绝双倍 delta 叠加）
    // =========================================================================
    if (shouldRun("P0-3"))
      await t.test("[P0-3][R2-BUG02] 共享 liveStore 线程流式增量仅追加一次，不发生双倍重复（主/侧 × PC/手机 + PC同屏）", async () => {
        for (const target of MATRIX_TARGETS) {
          mock.resetThreads();
          await h.bootPage(target);
          let rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");

          // 先切走再切回（保证该线程已落入 liveStore 并完成引用装载）
          if (target.mode === "main") {
            await cdp.eval(`window.location.hash = ${JSON.stringify(`thread=${PARENT_ID}`)};`);
            await h.waitFor(`document.querySelector("main.conversation")?.dataset.threadId === ${JSON.stringify(PARENT_ID)}`);
            rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
          }

          // 连续推送两段 streaming delta（暂不发 item/completed，直接检验实时增量拼接！）
          mock.pushEvent({
            method: "turn/started",
            params: { threadId: CODEX_PARITY_ID, turn: { id: "p03-turn", status: "inProgress", items: [] } },
          });
          mock.pushEvent({
            method: "item/started",
            params: {
              threadId: CODEX_PARITY_ID,
              turnId: "p03-turn",
              item: { id: "p03-a1", type: "agentMessage", status: "inProgress", text: "" },
            },
          });
          mock.pushEvent({
            method: "item/agentMessage/delta",
            params: { threadId: CODEX_PARITY_ID, turnId: "p03-turn", itemId: "p03-a1", delta: "单源片段A_" },
          });
          mock.pushEvent({
            method: "item/agentMessage/delta",
            params: { threadId: CODEX_PARITY_ID, turnId: "p03-turn", itemId: "p03-a1", delta: "单源片段B" },
          });

          await h.waitFor(
            `(document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "").includes("单源片段B")`,
          );
          await new Promise(resolve => setTimeout(resolve, 120));
          const text = await cdp.eval(`document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || ""`);
          assert.equal((text.match(/单源片段A_/g) || []).length, 1, `[${target.label}] 增量片段A必须精确出现 1 次，实得：${text}`);
          assert.equal((text.match(/单源片段B/g) || []).length, 1, `[${target.label}] 增量片段B必须精确出现 1 次，实得：${text}`);
          assert.equal(cdp.exceptions.length, 0, `[${target.label}] 不得有异常：${cdp.exceptions.join(" | ")}`);
        }

        // PC 额外验证：主面板与侧边面板先后/共享同线程，流式增量在 liveStore 与两处 DOM 均严格为单倍
        mock.resetThreads();
        await h.bootPage(MATRIX_TARGETS[0]);
        const sideSel = await h.openThreadInTarget(MATRIX_TARGETS[1], CODEX_PARITY_ID, "保留基底消息");
        // 把主面板也切到同一线程 CODEX_PARITY_ID（此时 liveStore 与主面板同看该线程）
        await cdp.eval(`window.location.hash = ${JSON.stringify(`thread=${CODEX_PARITY_ID}`)};`);
        const mainSel = `main.conversation[data-pane-mode="main"][data-thread-id=${JSON.stringify(CODEX_PARITY_ID)}]`;
        await h.waitFor(
          `(document.querySelector(${JSON.stringify(mainSel)})?.querySelector(".messages")?.textContent || "").includes("保留基底消息")`,
        );

        mock.state.threads.get(CODEX_PARITY_ID).turns.push({
          id: "p03-both",
          status: "inProgress",
          items: [{ id: "p03-ba1", type: "agentMessage", status: "inProgress", text: "同屏唯一增量X" }],
        });
        mock.pushEvent({
          method: "turn/started",
          params: { threadId: CODEX_PARITY_ID, turn: { id: "p03-both", status: "inProgress", items: [] } },
        });
        mock.pushEvent({
          method: "item/started",
          params: {
            threadId: CODEX_PARITY_ID,
            turnId: "p03-both",
            item: { id: "p03-ba1", type: "agentMessage", status: "inProgress", text: "" },
          },
        });
        mock.pushEvent({
          method: "item/agentMessage/delta",
          params: { threadId: CODEX_PARITY_ID, turnId: "p03-both", itemId: "p03-ba1", delta: "同屏唯一增量X" },
        });
        await h.waitFor(
          `(document.querySelector(${JSON.stringify(mainSel)})?.querySelector(".messages")?.textContent || "").includes("同屏唯一增量X")`,
        );

        // 返回父会话使右侧侧边标签恢复可见，核对主曾看与侧恢复看均只有 1 份增量，且主面板与 liveStore 绝不共享 turn/items 引用
        const aliasing = await cdp.eval(`(async () => {
        const [{ getMainConversationPane }, { getLiveThreadStore }, { session }, { privateInputScope }] = await Promise.all([
          import("/core/pane-registry.js"),
          import("/features/conversation/live-store.js"),
          import("/core/state.js"),
          import("/features/session/capabilities.js"),
        ]);
        const mainPane = getMainConversationPane();
        const scope = privateInputScope(session);
        const live = getLiveThreadStore(scope, ${JSON.stringify(CODEX_PARITY_ID)});
        const paneTurn = mainPane?.state?.turns?.get("p03-both");
        const liveTurn = live?.turns?.get("p03-both");
        return {
          hasPaneTurn: Boolean(paneTurn),
          hasLiveTurn: Boolean(liveTurn),
          sameTurnRef: paneTurn === liveTurn,
          sameItemsRef: paneTurn?.items === liveTurn?.items,
          paneText: paneTurn?.items?.[0]?.text || "",
          liveText: liveTurn?.items?.[0]?.text || "",
        };
      })()`);
        assert.equal(aliasing.hasPaneTurn, true, "主面板必须包含实时轮次 p03-both");
        assert.equal(aliasing.hasLiveTurn, true, "liveStore 必须包含实时轮次 p03-both");
        assert.equal(aliasing.sameTurnRef, false, "主面板与 liveStore 绝不得共享同一个 turn 对象引用");
        assert.equal(aliasing.sameItemsRef, false, "主面板与 liveStore 绝不得共享同一个 turn.items 数组引用");
        assert.equal(aliasing.paneText, "同屏唯一增量X");
        assert.equal(aliasing.liveText, "同屏唯一增量X");
        const mainCount = await cdp.eval(
          `((document.querySelector(${JSON.stringify(mainSel)})?.querySelector(".messages")?.textContent || "").match(/同屏唯一增量X/g) || []).length`,
        );
        assert.equal(mainCount, 1, "主面板同看时增量不得翻倍");
        await h.waitFor(
          `document.getElementById("related-session-back")?.hidden === false && getComputedStyle(document.querySelector("main.conversation")).transform === "none"`,
        );
        await cdp.clickSelector("#related-session-back");
        await h.waitFor(
          `(document.querySelector(${JSON.stringify(sideSel)})?.querySelector(".messages")?.textContent || "").includes("同屏唯一增量X")`,
        );
        const sideCount = await cdp.eval(
          `((document.querySelector(${JSON.stringify(sideSel)})?.querySelector(".messages")?.textContent || "").match(/同屏唯一增量X/g) || []).length`,
        );
        assert.equal(sideCount, 1, "侧边面板恢复后 liveStore 增量绝不得出现双倍叠加");
        assert.equal(cdp.exceptions.length, 0);
      });

    // =========================================================================
    // [P0-4 / R2-BUG03] blockingRequestState.requests === null 且存在已解决记录时零 TypeError 且正确过滤
    // =========================================================================
    if (shouldRun("P0-4"))
      await t.test("[P0-4][R2-BUG03] requests===null 且存在已解决审批时零崩溃并过滤已处理项（主/侧 × PC/手机）", async () => {
        for (const target of MATRIX_TARGETS) {
          mock.resetThreads();
          await h.bootPage(target);

          // 先在未打开 REQUEST_PARITY_ID 时收到 serverRequest/resolved，使 blockingRequestState.requests===null 且 completed 含 req-done-p0
          mock.pushEvent({
            method: "serverRequest/resolved",
            params: { threadId: REQUEST_PARITY_ID, requestId: "req-done-p0" },
          });
          await new Promise(resolve => setTimeout(resolve, 80));

          // 再打开目标线程：session-reader / 主读须在不崩 TypeError 的前提下过滤 req-done-p0 并渲染 req-keep-p0
          const rootSel = await h.openThreadInTarget(target, REQUEST_PARITY_ID, "审批等待正文");
          // 再推送一次普通事件触发 pullStateFromLiveStore -> syncAuthoritativeRequests 覆盖热路径
          mock.pushEvent({
            method: "item/agentMessage/delta",
            params: { threadId: REQUEST_PARITY_ID, turnId: "req-turn-1", itemId: "req-a1", delta: "·热同步" },
          });
          await h.waitFor(
            `(document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "").includes("·热同步")`,
          );

          const approvalText = await cdp.eval(
            `document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".approval-area")?.textContent || ""`,
          );
          assert.ok(approvalText.includes("echo keep-p0"), `[${target.label}] 未解决审批 echo keep-p0 必须展示，实得：${approvalText}`);
          assert.ok(!approvalText.includes("echo done-p0"), `[${target.label}] 已解决审批 echo done-p0 不得复活，实得：${approvalText}`);
          assert.equal(cdp.exceptions.length, 0, `[${target.label}] requests===null 时不得抛 TypeError：${cdp.exceptions.join(" | ")}`);
        }
      });

    // =========================================================================
    // [Suite 5] 生命周期、历史分页、队列版本、回退、隔离与未读对等（R1-BUG2/4/5/6, R2-BUG07/09/10）
    // =========================================================================
    if (shouldRun("Suite5"))
      await t.test(
        "[Suite 5][R1-BUG2/4/5/6][R2-BUG07/09/10] 生命周期、过期分页、队列防覆写、回退、第三方隔离与未读（主/侧 × PC/手机）",
        async () => {
          for (const target of MATRIX_TARGETS) {
            mock.resetThreads();
            await h.bootPage(target);

            // 5.1 [R1-BUG2] 已过期临时侧边：显示过期横幅、只读、仍允许加载更早分页历史（自动触顶或手动点击），并在最后一页隐藏分页按钮，且忽略后续 WS 实时增量
            const expSel = await h.openThreadInTarget(target, EXPIRED_PARITY_ID, "过期前保留末轮消息");
            const expCheck = await cdp.eval(`(() => {
          const root = document.querySelector(${JSON.stringify(expSel)});
          const banner = root?.querySelector(".side-thread-expired-banner");
          const loadBtn = root?.querySelector(".history-load");
          const text = root?.querySelector(".messages")?.textContent || "";
          if (loadBtn && !text.includes("更早分页旧消息")) loadBtn.click();
          return { bannerVisible: banner && !banner.hidden, hasLoadBtn: !!loadBtn, olderAlreadyLoaded: text.includes("更早分页旧消息") };
        })()`);
            assert.equal(expCheck.bannerVisible, true, `[${target.label}][R1-BUG2] 过期临时侧边必须展示过期横幅`);
            assert.ok(
              expCheck.hasLoadBtn || expCheck.olderAlreadyLoaded,
              `[${target.label}][R1-BUG2] 过期临时侧边必须支持读取更早分页历史`,
            );
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(expSel)})?.querySelector(".messages")?.textContent || "").includes("更早分页旧消息")`,
            );
            // [R1-BUG4] 加载完最后一页（nextCursor: null）后更早加载按钮必须消失
            await h.waitFor(`!document.querySelector(${JSON.stringify(`${expSel} .history-load`)})`);
            // 推送实时增量给已过期线程：绝不得写入正文
            mock.pushEvent({
              method: "turn/started",
              params: { threadId: EXPIRED_PARITY_ID, turn: { id: "exp-live", status: "inProgress", items: [] } },
            });
            mock.pushEvent({
              method: "item/agentMessage/delta",
              params: { threadId: EXPIRED_PARITY_ID, turnId: "exp-live", itemId: "exp-la", delta: "不应复活内容" },
            });
            await new Promise(resolve => setTimeout(resolve, 100));
            const expTextAfterLive = await cdp.eval(
              `document.querySelector(${JSON.stringify(expSel)})?.querySelector(".messages")?.textContent || ""`,
            );
            assert.ok(!expTextAfterLive.includes("不应复活内容"), `[${target.label}][R1-BUG2] 过期线程不得接收实时流复活`);

            // 5.2 打开普通对等线程，集中验证 R1-BUG5 / R1-BUG6 / R2-BUG07 / R2-BUG09 / R2-BUG10
            const codexEntry = mock.state.threads.get(CODEX_PARITY_ID);
            codexEntry.turns.push({
              id: "c-turn-revert",
              status: "completed",
              items: [{ id: "c-rev-1", type: "agentMessage", status: "completed", text: "待回退消息" }],
            });
            codexEntry.transcriptEvents = [
              { turnId: "c-turn-1", item: { id: "te-1", type: "contextCompaction", status: "completed", completed: true } },
            ];
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "待回退消息");

            // [R2-BUG09] 推送无关第三线程事件：不得串入当前面板 DOM
            mock.pushEvent({
              method: "turn/started",
              params: { threadId: OTHER_THREAD_ID, turn: { id: "other-t2", status: "inProgress", items: [] } },
            });
            mock.pushEvent({
              method: "item/started",
              params: {
                threadId: OTHER_THREAD_ID,
                turnId: "other-t2",
                item: { id: "other-a2", type: "agentMessage", status: "inProgress", text: "" },
              },
            });
            mock.pushEvent({
              method: "item/agentMessage/delta",
              params: { threadId: OTHER_THREAD_ID, turnId: "other-t2", itemId: "other-a2", delta: "第三线程串页毒丸" },
            });
            mock.pushEvent({
              method: "turn/completed",
              params: { threadId: OTHER_THREAD_ID, turn: { id: "other-t2", status: "completed" } },
            });
            await new Promise(resolve => setTimeout(resolve, 80));
            const afterOther = await cdp.eval(
              `document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || ""`,
            );
            assert.ok(!afterOther.includes("第三线程串页毒丸"), `[${target.label}][R2-BUG09] 无关线程事件不得泄漏到当前面板`);

            // [R2-BUG10] 后台第三线程完成后侧栏标 .thread-state.unread；同时前台可见且贴底的当前线程完成轮次后 liveStore 不得误标 unread
            const otherUnread = await cdp.eval(`(() => {
          return Boolean(document.querySelector('#sidebar-content .thread-row[data-thread-id="${OTHER_THREAD_ID}"] .thread-state.unread'));
        })()`);
            assert.equal(otherUnread, true, `[${target.label}][R2-BUG10] 后台完成轮次必须在侧栏渲染 .thread-state.unread`);
            mock.pushEvent({
              method: "turn/started",
              params: { threadId: CODEX_PARITY_ID, turn: { id: "c-fg-read", status: "inProgress", items: [] } },
            });
            mock.pushEvent({
              method: "item/completed",
              params: {
                threadId: CODEX_PARITY_ID,
                turnId: "c-fg-read",
                item: { id: "c-fg-a", type: "agentMessage", status: "completed", text: "前台已读轮次" },
              },
            });
            mock.pushEvent({
              method: "turn/completed",
              params: { threadId: CODEX_PARITY_ID, turn: { id: "c-fg-read", status: "completed" } },
            });
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "").includes("前台已读轮次")`,
            );
            if (target.mode === "main") {
              const fgStoreUnread = await cdp.eval(`(async () => {
            const ls = await import("/features/conversation/live-store.js");
            const cap = await import("/features/session/capabilities.js");
            const st = await import("/core/state.js");
            const store = ls.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
            return store?.thread?.priority?.attentionState === "unread" || store?.thread?.hasUnreadTurn === true;
          })()`);
              assert.equal(fgStoreUnread, false, `[${target.label}][R2-BUG10] 前台可见且贴底的会话完成轮次后不得在 liveStore 误标未读`);
            }

            // [R1-BUG5] 较新的 WS thread/queue/changed (rev=5) 不得被过时的 /api/read/thread (rev=1) 覆写回旧队列
            mock.state.onReadThread = async body => {
              if (body.threadId !== CODEX_PARITY_ID) return null;
              const base = { ...codexEntry };
              delete base.turns;
              return {
                status: 200,
                body: {
                  thread: {
                    ...base,
                    queueEpoch: "ep-q",
                    queueRevision: 1,
                    queuedMessages: [{ id: "q-old", prompt: "旧排队消息-rev1" }],
                  },
                },
              };
            };
            mock.pushEvent({
              method: "thread/queue/changed",
              params: {
                threadId: CODEX_PARITY_ID,
                queueEpoch: "ep-q",
                queueRevision: 5,
                queuedMessages: [{ id: "q-new", prompt: "最新排队消息-rev5" }],
              },
            });
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".queued-area")?.textContent || "").includes("最新排队消息-rev5")`,
            );
            // 触发一次读线程（例如 remote/sidebarChanged）让旧快照返回
            mock.pushEvent({ method: "remote/sidebarChanged", params: { threadId: CODEX_PARITY_ID, title: "对等核心线程" } });
            await new Promise(resolve => setTimeout(resolve, 260));
            const qText = await cdp.eval(
              `document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".queued-area")?.textContent || ""`,
            );
            assert.ok(qText.includes("最新排队消息-rev5"), `[${target.label}][R1-BUG5] 较新队列 rev=5 不得被旧线程快照 rev=1 覆盖`);
            assert.ok(!qText.includes("旧排队消息-rev1"), `[${target.label}][R1-BUG5] 旧队列内容不得回流`);
            mock.state.onReadThread = null;
            // 清空队列以便后续步骤干净
            mock.pushEvent({
              method: "thread/queue/changed",
              params: { threadId: CODEX_PARITY_ID, queueEpoch: "ep-q", queueRevision: 6, queuedMessages: [] },
            });

            // [R2-BUG07] + [R1-BUG6] remote/threadReverted 立即清除被回退轮次，且 history 刷新干净替换 transcriptEvents 不重复
            codexEntry.turns = codexEntry.turns.filter(turn => turn.id !== "c-turn-revert");
            codexEntry.transcriptEvents = [
              { turnId: "c-turn-1", item: { id: "te-2", type: "contextCompaction", status: "completed", completed: true } },
            ];
            mock.pushEvent({ method: "remote/threadReverted", params: { threadId: CODEX_PARITY_ID } });
            await h.waitFor(`(() => {
          const text = document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "";
          return !text.includes("待回退消息") && text.includes("保留基底消息");
        })()`);
            const afterRevert = await cdp.eval(
              `document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || ""`,
            );
            assert.ok(!afterRevert.includes("待回退消息"), `[${target.label}][R2-BUG07] 被回退轮次不得残留`);
            assert.ok(afterRevert.includes("保留基底消息"), `[${target.label}][R2-BUG07] 回退后保留轮次必须继续可见`);
            assert.equal(cdp.exceptions.length, 0, `[${target.label}] Suite 5 不得有异常：${cdp.exceptions.join(" | ")}`);
          }
        },
      );

    // =========================================================================
    // [Suite 6] 发送约束、排队、停止、压缩锁、IME、防连点、/goal 与草稿对等
    // 覆盖 R2-BUG04/06/11, R3-BUG1/2/5/6/7/8/9
    // =========================================================================
    if (shouldRun("Suite6"))
      await t.test(
        "[Suite 6][R2-BUG04/06/11][R3-BUG1/2/5/6/7/8/9] 输入区发送/排队/停止/压缩锁/IME/连点/目标/草稿对等（主/侧 × PC/手机）",
        async () => {
          for (const target of MATRIX_TARGETS) {
            mock.resetThreads();
            await h.bootPage(target);
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");

            // 6.1 [R2-BUG04] + [R3-BUG6] + [R3-BUG9]:
            // deliveryState:"accepted" + queuedMessages:[] 判为直发；发送中不提前插正文；连点只发 1 次；
            // 成功回执后展示 1 次且不进 queued-area；原生 userMessage 到达去重仍为 1 次；草稿清零不复活
            let sendCalls = 0;
            let releaseSend = null;
            let lastSendBody = null;
            mock.state.onSendAction = async (body, requestId) => {
              sendCalls += 1;
              lastSendBody = body;
              await new Promise(resolve => {
                releaseSend = resolve;
              });
              const turnId = "turn-s6-direct-1";
              return {
                status: 200,
                body: {
                  requestId,
                  state: "completed",
                  result: {
                    ok: true,
                    threadId: body.threadId,
                    turnId,
                    clientUserMessageId: body.clientUserMessageId,
                    deliveryState: "accepted",
                    queuedMessages: [],
                  },
                },
              };
            };

            await h.setPromptText(rootSel, "对等直发测试消息");
            await h.waitFor(`document.querySelector(${JSON.stringify(`${rootSel} .send-button`)})?.disabled === false`);
            // 连续快速点击两次发送按钮（R3-BUG6 并发防重入）
            await cdp.clickSelector(`${rootSel} .send-button`);
            await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .send-button`)})?.click()`);
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .composer-send-status`)})?.textContent || "").includes("发送中")`,
            );
            const sendDeadline = Date.now() + 5000;
            while (sendCalls < 1 && Date.now() < sendDeadline) {
              await new Promise(resolve => setTimeout(resolve, 20));
            }
            await new Promise(resolve => setTimeout(resolve, 60));
            const whileInFlight = await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || ""`);
            assert.ok(!whileInFlight.includes("对等直发测试消息"), `[${target.label}][AGENTS.md] 发送中未确认前不得提前插入正文`);
            assert.equal(sendCalls, 1, `[${target.label}][R3-BUG6] 在途期间连点发送按钮只能发起 1 次请求`);

            releaseSend();
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "").includes("对等直发测试消息")`,
            );
            await h.waitFor(
              `!(document.querySelector(${JSON.stringify(`${rootSel} .composer-send-status`)})?.textContent || "").includes("发送中")`,
            );
            const queuedTextAfterDirect = await cdp.eval(
              `document.querySelector(${JSON.stringify(`${rootSel} .queued-area`)})?.textContent || ""`,
            );
            assert.ok(
              !queuedTextAfterDirect.includes("对等直发测试消息"),
              `[${target.label}][R2-BUG04] accepted+queuedMessages:[] 必须按直发而非排队处理`,
            );
            const promptAfterSubmit = await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .prompt-editor`)})?.value || ""`);
            assert.equal(promptAfterSubmit, "", `[${target.label}][R3-BUG9] 成功发送后草稿必须清空`);

            // 推送同 clientUserMessageId 的原生 userMessage，断言去重后仅出现 1 次
            mock.state.threads.get(CODEX_PARITY_ID).turns.push({
              id: "turn-s6-direct-1",
              status: "completed",
              items: [
                {
                  id: "native-u-s6-1",
                  type: "userMessage",
                  clientUserMessageId: lastSendBody.clientUserMessageId,
                  content: [{ type: "text", text: "对等直发测试消息" }],
                },
              ],
            });
            mock.pushEvent({
              method: "turn/started",
              params: { threadId: CODEX_PARITY_ID, turn: { id: "turn-s6-direct-1", status: "inProgress", items: [] } },
            });
            mock.pushEvent({
              method: "item/completed",
              params: {
                threadId: CODEX_PARITY_ID,
                turnId: "turn-s6-direct-1",
                item: {
                  id: "native-u-s6-1",
                  type: "userMessage",
                  clientUserMessageId: lastSendBody.clientUserMessageId,
                  content: [{ type: "text", text: "对等直发测试消息" }],
                },
              },
            });
            mock.pushEvent({
              method: "turn/completed",
              params: { threadId: CODEX_PARITY_ID, turn: { id: "turn-s6-direct-1", status: "completed" } },
            });
            await new Promise(resolve => setTimeout(resolve, 140));
            const dupCount = await cdp.eval(
              `((document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "").match(/对等直发测试消息/g) || []).length`,
            );
            assert.equal(dupCount, 1, `[${target.label}][R2-BUG04] 原生消息接替后必须精确显示 1 次`);

            // 6.2 [R2-BUG04 finally] + [R2-BUG11]: 明确发送失败（HTTP 400）时清除发送中状态、不插正文并恢复草稿
            mock.state.onSendAction = async () => ({ status: 400, body: { message: "模拟上游发送失败" } });
            await h.setPromptText(rootSel, "失败待恢复草稿文本");
            await h.waitFor(`document.querySelector(${JSON.stringify(`${rootSel} .send-button`)})?.disabled === false`);
            await cdp.clickSelector(`${rootSel} .send-button`);
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .prompt-editor`)})?.value || "") === "失败待恢复草稿文本" && !(document.querySelector(${JSON.stringify(`${rootSel} .composer-send-status`)})?.textContent || "").includes("发送中")`,
            );
            const textAfterFail = await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || ""`);
            assert.ok(!textAfterFail.includes("失败待恢复草稿文本"), `[${target.label}][R2-BUG04] 发送失败绝不得把消息写入正文`);

            // 6.3 [R3-BUG5]: IME compositionstart/compositionend 保留规范文本不损坏撤销栈
            await h.setPromptText(rootSel, "初始词");
            await cdp.eval(`(() => {
          const p = document.querySelector(${JSON.stringify(`${rootSel} .prompt-editor`)});
          p.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "拼音" }));
          p.value = "初始词中文";
          p.dispatchEvent(new Event("input", { bubbles: true }));
          p.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
        })()`);
            const afterIme = await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .prompt-editor`)})?.value || ""`);
            assert.equal(afterIme, "初始词中文", `[${target.label}][R3-BUG5] IME 结束必须完整保留规范文本`);
            await h.setPromptText(rootSel, "");

            // 6.4 [R2-BUG06] + [R3-BUG1]: 活跃态空输入切换为停止按钮（点击触发 interrupt），有输入发送入队并可即时清空
            let stopCalls = 0;
            mock.state.onStopAction = async (_b, reqId) => {
              stopCalls += 1;
              return { status: 200, body: { requestId: reqId, state: "completed", result: { ok: true } } };
            };
            mock.state.threads.get(CODEX_PARITY_ID).status = { type: "active" };
            mock.pushEvent({ method: "thread/status/changed", params: { threadId: CODEX_PARITY_ID, status: { type: "active" } } });
            await h.waitFor(`(() => {
          const btn = document.querySelector(${JSON.stringify(`${rootSel} .send-button`)});
          return btn && !btn.disabled && /停止/.test(btn.getAttribute("aria-label") || btn.title || "");
        })()`);
            await cdp.clickSelector(`${rootSel} .send-button`);
            await h.waitFor(`true`);
            await new Promise(resolve => setTimeout(resolve, 120));
            assert.ok(stopCalls >= 1, `[${target.label}][R3-BUG1] 活跃态空输入点击停止必须触发中断接口`);

            // 活跃态入队发送 + queueChanged 即时清空（R2-BUG06）
            mock.state.onSendAction = async (body, requestId) => {
              const entry = mock.state.threads.get(body.threadId);
              const qItems = [{ id: "q-s6-1", prompt: body.prompt }];
              if (entry) {
                entry.queueEpoch = "ep-s6";
                entry.queueRevision = 2;
                entry.queuedMessages = qItems;
              }
              return {
                status: 200,
                body: {
                  requestId,
                  state: "completed",
                  result: {
                    ok: true,
                    threadId: body.threadId,
                    deliveryState: "queued",
                    queueEpoch: "ep-s6",
                    queueRevision: 2,
                    queuedMessages: qItems,
                  },
                },
              };
            };
            await h.setPromptText(rootSel, "活跃入队消息A");
            await h.waitFor(`(() => {
          const btn = document.querySelector(${JSON.stringify(`${rootSel} .send-button`)});
          return btn && !btn.disabled && !/停止/.test(btn.getAttribute("aria-label") || "");
        })()`);
            await cdp.clickSelector(`${rootSel} .send-button`);
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .queued-area`)})?.textContent || "").includes("活跃入队消息A")`,
            );
            mock.state.threads.get(CODEX_PARITY_ID).queuedMessages = [];
            mock.state.threads.get(CODEX_PARITY_ID).queueRevision = 3;
            mock.pushEvent({
              method: "thread/queue/changed",
              params: { threadId: CODEX_PARITY_ID, queueEpoch: "ep-s6", queueRevision: 3, queuedMessages: [] },
            });
            await h.waitFor(
              `!(document.querySelector(${JSON.stringify(`${rootSel} .queued-area`)})?.textContent || "").includes("活跃入队消息A")`,
            );
            mock.state.onSendAction = null;

            // 6.5 [R3-BUG2]: 压缩锁定且服务不支持 compactionQueueSend 时拦截发送，不得发出 /api/action/send
            const cmpSel = await h.openThreadInTarget(target, COMPACT_PARITY_ID, "压缩中基底消息");
            let compactSendCount = 0;
            mock.state.onSendAction = async (_b, reqId) => {
              compactSendCount += 1;
              return { status: 200, body: { requestId: reqId, state: "completed", result: { ok: true } } };
            };
            await h.setPromptText(cmpSel, "压缩期间尝试发送");
            await new Promise(resolve => setTimeout(resolve, 60));
            await cdp.eval(`(() => {
          const form = document.querySelector(${JSON.stringify(`${cmpSel} form.composer`)});
          form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        })()`);
            await new Promise(resolve => setTimeout(resolve, 120));
            assert.equal(compactSendCount, 0, `[${target.label}][R3-BUG2] 压缩锁期间不得放行未经许可的 /api/action/send`);
            mock.state.onSendAction = null;

            // 6.6 [R3-BUG7]:
            // (1) 不支持 goalComposer 的线程按 72dc6824 语义关闭 /goal 前缀解析，输入 "/goal 目标校验" 作为普通正文完整发送、绝不静默剥离 /goal，也不得调用 /api/action/setGoal；
            // (2) 支持 goalComposer 但存在阻断条件（已有未完成目标）的线程输入 "/goal 目标校验" 提交时必须拦截发送且完整保留输入框内 /goal 前缀，按线程校验 /api/action/send 与 /api/action/setGoal 均零新增请求。
            const ngSel = await h.openThreadInTarget(target, NOGOAL_PARITY_ID, "禁目标基底消息");
            const noGoalSentBodies = [];
            mock.state.onSendAction = async (body, reqId) => {
              noGoalSentBodies.push(body);
              return {
                status: 200,
                body: {
                  requestId: reqId,
                  state: "completed",
                  result: { ok: true, threadId: body.threadId, deliveryState: "accepted", queuedMessages: [] },
                },
              };
            };
            const ngLogStart = mock.apiLog.length;
            await h.setPromptText(ngSel, "/goal 目标校验");
            await h.waitFor(`document.querySelector(${JSON.stringify(`${ngSel} .send-button`)})?.disabled === false`);
            await cdp.eval(`(() => {
          const form = document.querySelector(${JSON.stringify(`${ngSel} form.composer`)});
          form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        })()`);
            const ngDeadline = Date.now() + 4000;
            while (noGoalSentBodies.length < 1 && Date.now() < ngDeadline) {
              await new Promise(resolve => setTimeout(resolve, 20));
            }
            assert.equal(noGoalSentBodies.length, 1, `[${target.label}][R3-BUG7] 禁目标线程应按普通消息完整发送`);
            assert.equal(
              noGoalSentBodies[0]?.prompt,
              "/goal 目标校验",
              `[${target.label}][R3-BUG7] 禁目标线程不得静默剥离 /goal 前缀，实得：${noGoalSentBodies[0]?.prompt}`,
            );
            const ngSetGoalCalls = mock.apiLog
              .slice(ngLogStart)
              .filter(entry => entry.path === "/api/action/setGoal" && entry.body?.threadId === NOGOAL_PARITY_ID);
            assert.deepEqual(
              ngSetGoalCalls,
              [],
              `[${target.label}][R3-BUG7] 禁目标线程不得调用 /api/action/setGoal，实得：${JSON.stringify(ngSetGoalCalls)}`,
            );
            mock.state.onSendAction = null;

            // 切到支持 goalComposer 的 CODEX_PARITY_ID 并写入进行中目标，校验 /goal 被阻断时不剥离前缀且不发 send/setGoal 请求
            mock.state.threads.get(CODEX_PARITY_ID).status = { type: "idle" };
            mock.state.threads.get(CODEX_PARITY_ID).goal = { objective: "进行中目标", status: "active" };
            const goalBlockedSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
            mock.pushEvent({
              method: "thread/goal/updated",
              params: { threadId: CODEX_PARITY_ID, goal: { objective: "进行中目标", status: "active" } },
            });
            await new Promise(resolve => setTimeout(resolve, 80));
            let blockedGoalSendCalls = 0;
            mock.state.onSendAction = async (_b, reqId) => {
              blockedGoalSendCalls += 1;
              return { status: 200, body: { requestId: reqId, state: "completed", result: { ok: true } } };
            };
            const blockedLogStart = mock.apiLog.length;
            await h.setPromptText(goalBlockedSel, "/goal 目标校验");
            await new Promise(resolve => setTimeout(resolve, 60));
            await cdp.eval(`(() => {
          const form = document.querySelector(${JSON.stringify(`${goalBlockedSel} form.composer`)});
          form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        })()`);
            await new Promise(resolve => setTimeout(resolve, 120));
            const blockedGoalPrompt = await cdp.eval(
              `document.querySelector(${JSON.stringify(`${goalBlockedSel} .prompt-editor`)})?.value || ""`,
            );
            assert.ok(
              blockedGoalPrompt.includes("/goal"),
              `[${target.label}][R3-BUG7] /goal 被阻断时不得静默剥离 /goal 前缀，实得：${blockedGoalPrompt}`,
            );
            assert.equal(blockedGoalSendCalls, 0, `[${target.label}][R3-BUG7] /goal 被阻断时不得调用 /api/action/send`);
            const blockedGoalWriteCalls = mock.apiLog
              .slice(blockedLogStart)
              .filter(
                entry =>
                  (entry.path === "/api/action/send" || entry.path === "/api/action/setGoal") && entry.body?.threadId === CODEX_PARITY_ID,
              );
            assert.deepEqual(
              blockedGoalWriteCalls,
              [],
              `[${target.label}][R3-BUG7] /goal 被阻断时目标线程不得产生 /api/action/send 或 /api/action/setGoal 请求，实得：${JSON.stringify(blockedGoalWriteCalls)}`,
            );
            await h.setPromptText(goalBlockedSel, "");
            delete mock.state.threads.get(CODEX_PARITY_ID).goal;
            mock.pushEvent({ method: "thread/goal/cleared", params: { threadId: CODEX_PARITY_ID } });
            await new Promise(resolve => setTimeout(resolve, 60));
            mock.state.onSendAction = null;

            // 6.7 [R3-BUG8]: 发送在途期间切走后请求失败，不得把失败草稿污染到其他线程输入框
            if (target.mode === "main") {
              mock.state.threads.get(CODEX_PARITY_ID).status = { type: "idle" };
              let failRelease = null;
              let sendEntered = null;
              const sendStarted = new Promise(resolve => {
                sendEntered = resolve;
              });
              mock.state.onSendAction = async () => {
                sendEntered?.();
                await new Promise(resolve => {
                  failRelease = resolve;
                });
                return { status: 400, body: { message: "切走后失败" } };
              };
              const sSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
              await h.setPromptText(sSel, "旧线程失败草稿");
              await h.waitFor(`(() => {
            const btn = document.querySelector(${JSON.stringify(`${sSel} .send-button`)});
            if (!btn || btn.disabled || /停止/.test(btn.getAttribute("aria-label") || "")) return false;
            const r = btn.getBoundingClientRect();
            const top = r.width > 0 && r.height > 0 ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
            return !!top && (top === btn || btn.contains(top));
          })()`);
              const clickInfo67 = await cdp.clickSelector(`${sSel} .send-button`);
              await Promise.race([
                sendStarted,
                new Promise((_, rej) =>
                  setTimeout(async () => {
                    const d = await cdp
                      .eval(`(async () => {
                const reg = await import("/core/pane-registry.js");
                const ps = await import("/features/conversation/pending-state.js");
                const st = await import("/core/state.js");
                const btn = document.querySelector(${JSON.stringify(`${sSel} .send-button`)});
                const p = document.querySelector(${JSON.stringify(`${sSel} .prompt-editor`)});
                const ws = document.querySelector(".workspace");
                const mc = document.querySelector("main.conversation");
                const r = btn?.getBoundingClientRect();
                const stack = r ? document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2).map(e => e.tagName + "." + e.className + "#" + e.id) : [];
                return {
                  target: ${JSON.stringify(target.label)},
                  prompt: p?.value,
                  btnDisabled: btn?.disabled,
                  btnLabel: btn?.getAttribute("aria-label"),
                  wsInert: ws?.inert, wsHidden: ws?.hidden, wsClass: ws?.className, wsPE: ws && getComputedStyle(ws).pointerEvents,
                  mcInert: mc?.inert, mcHidden: mc?.hidden, mcPE: mc && getComputedStyle(mc).pointerEvents,
                  btnPE: btn && getComputedStyle(btn).pointerEvents,
                  stack,
                  mainSelected: reg.readMainSessionState().selectedId,
                  mainThreadId: reg.readMainSessionState().thread?.id,
                  mainThreadStatus: reg.readMainSessionState().thread?.status,
                  pending: !!ps.pending,
                  busy: st.getBusy(),
                  connected: st.getConnected(),
                  notices: [...document.querySelectorAll("#notice, .notice, [role='alert']")].map(n => n.textContent.trim()).filter(Boolean),
                };
              })()`)
                      .catch(e => String(e));
                    rej(
                      new Error(
                        `发送请求未进入在途 click=${JSON.stringify(clickInfo67)} diag=${JSON.stringify(d)} apiTail=${JSON.stringify(mock.apiLog.slice(-6))}`,
                      ),
                    );
                  }, 2500),
                ),
              ]);
              // 切到父会话并在父会话输入框写入内容
              const pSel = await h.openThreadInTarget(target, PARENT_ID, "父会话初始正文");
              await h.setPromptText(pSel, "父会话当前输入");
              assert.ok(failRelease, `[${target.label}][R3-BUG8] 切走前发送请求必须确已进入在途`);
              failRelease();
              await new Promise(resolve => setTimeout(resolve, 180));
              const pVal = await cdp.eval(`document.querySelector(${JSON.stringify(`${pSel} .prompt-editor`)})?.value || ""`);
              assert.equal(pVal, "父会话当前输入", `[${target.label}][R3-BUG8] 旧线程失败恢复绝不得污染当前线程输入框`);
              mock.state.onSendAction = null;
            }

            assert.equal(cdp.exceptions.length, 0, `[${target.label}] Suite 6 不得有异常：${cdp.exceptions.join(" | ")}`);
          }
        },
      );

    // =========================================================================
    // [Suite 7] PC 双面板同屏隔离 + 手机登出清理（R1-BUG3, R2-BUG05/08, R3-BUG3/4）
    // =========================================================================
    if (shouldRun("Suite7"))
      await t.test(
        "[Suite 7][R1-BUG3][R2-BUG05/08][R3-BUG3/4] 双面板同屏零抢焦点、登出清租约与清双附件、后台中断读与故障隔离（PC + 手机）",
        async () => {
          // --- 7A. PC 双面板同屏（1280×860） ---
          mock.resetThreads();
          await h.bootPage(MATRIX_TARGETS[0]);
          const sideSel = await h.openThreadInTarget(MATRIX_TARGETS[1], CODEX_PARITY_ID, "保留基底消息");
          const mainSel = `main.conversation[data-pane-mode="main"][data-thread-id=${JSON.stringify(PARENT_ID)}]`;

          // [R3-BUG4 方向 1] 主面板发起异步提示词优化 → 立即聚焦侧边输入框并把光标放到偏移 3 → 主面板异步完成后侧边焦点与选区纹丝不动
          let releaseMainOpt = null;
          let mainOptStartedResolve = null;
          const mainOptStarted = new Promise(resolve => {
            mainOptStartedResolve = resolve;
          });
          mock.state.onOptimizeAction = async (body, requestId) => {
            mainOptStartedResolve();
            await new Promise(resolve => {
              releaseMainOpt = resolve;
            });
            return {
              status: 200,
              body: {
                requestId,
                state: "completed",
                result: { ok: true, state: "completed", text: `主面板已优化：${body.input}`, totalTokens: 20 },
              },
            };
          };
          await h.setPromptText(mainSel, "主待优化");
          await h.waitFor(`document.querySelector(${JSON.stringify(`${mainSel} .prompt-optimize-button`)})?.disabled === false`);
          await cdp.clickSelector(`${mainSel} .prompt-optimize-button`);
          await Promise.race([
            mainOptStarted,
            new Promise((_, rej) => setTimeout(() => rej(new Error("主面板 optimizePrompt 未触发")), 4000)),
          ]);

          // 聚焦侧边输入框、键入文本并用统一编辑器选区接口设置非折叠选区区间 [1, 4]
          const preSideSel = await cdp.eval(`(async () => {
        const pe = await import("/features/composer/prompt-editor.js");
        const p = document.querySelector(${JSON.stringify(`${sideSel} .prompt-editor`)});
        p.focus();
        p.value = "侧边输入不变";
        p.dispatchEvent(new Event("input", { bubbles: true }));
        pe.setPromptSelection(p, 1, 4);
        return { start: p.selectionStart, end: p.selectionEnd };
      })()`);
          assert.deepEqual(preSideSel, { start: 1, end: 4 }, "侧边输入框前置选区必须成功定位在 [1, 4]");
          releaseMainOpt();
          await h.waitFor(`(document.querySelector(${JSON.stringify(`${mainSel} .prompt-editor`)})?.value || "").includes("主面板已优化")`);
          await new Promise(resolve => setTimeout(resolve, 100));
          const focusAfterMainOpt = await cdp.eval(`(() => {
        const sidePrompt = document.querySelector(${JSON.stringify(`${sideSel} .prompt-editor`)});
        return {
          activeIsSide: document.activeElement === sidePrompt,
          sideVal: sidePrompt?.value || "",
          selStart: sidePrompt?.selectionStart ?? -1,
          selEnd: sidePrompt?.selectionEnd ?? -1
        };
      })()`);
          assert.equal(focusAfterMainOpt.activeIsSide, true, "[PC][R3-BUG4] 主面板异步优化完成后绝不得从侧边输入框抢走焦点");
          assert.equal(focusAfterMainOpt.sideVal, "侧边输入不变", "[PC][R3-BUG4] 主面板异步优化不得改写侧边输入框文本");
          assert.deepEqual(
            [focusAfterMainOpt.selStart, focusAfterMainOpt.selEnd],
            [1, 4],
            "[PC][R3-BUG4] 主面板异步优化不得破坏侧边非折叠选区 [1, 4]",
          );

          // [R3-BUG4 方向 2] 侧边面板发起异步提示词优化 → 立即聚焦主面板输入框并设置非折叠选区 [1, 4] → 侧边完成后主面板焦点与选区纹丝不动
          let releaseSideOpt = null;
          let sideOptStartedResolve = null;
          const sideOptStarted = new Promise(resolve => {
            sideOptStartedResolve = resolve;
          });
          mock.state.onOptimizeAction = async (body, requestId) => {
            sideOptStartedResolve();
            await new Promise(resolve => {
              releaseSideOpt = resolve;
            });
            return {
              status: 200,
              body: {
                requestId,
                state: "completed",
                result: { ok: true, state: "completed", text: `侧边已优化：${body.input}`, totalTokens: 20 },
              },
            };
          };
          await h.setPromptText(sideSel, "侧待优化");
          await h.waitFor(`document.querySelector(${JSON.stringify(`${sideSel} .prompt-optimize-button`)})?.disabled === false`);
          await cdp.clickSelector(`${sideSel} .prompt-optimize-button`);
          await Promise.race([
            sideOptStarted,
            new Promise((_, rej) => setTimeout(() => rej(new Error("侧边面板 optimizePrompt 未触发")), 4000)),
          ]);

          const preMainSel = await cdp.eval(`(async () => {
        const pe = await import("/features/composer/prompt-editor.js");
        const p = document.querySelector(${JSON.stringify(`${mainSel} .prompt-editor`)});
        p.focus();
        p.value = "主区输入不变";
        p.dispatchEvent(new Event("input", { bubbles: true }));
        pe.setPromptSelection(p, 1, 4);
        return { start: p.selectionStart, end: p.selectionEnd };
      })()`);
          assert.deepEqual(preMainSel, { start: 1, end: 4 }, "主面板输入框前置选区必须成功定位在 [1, 4]");
          releaseSideOpt();
          await h.waitFor(`(document.querySelector(${JSON.stringify(`${sideSel} .prompt-editor`)})?.value || "").includes("侧边已优化")`);
          await new Promise(resolve => setTimeout(resolve, 100));
          const focusAfterSideOpt = await cdp.eval(`(() => {
        const mainPrompt = document.querySelector(${JSON.stringify(`${mainSel} .prompt-editor`)});
        return {
          activeIsMain: document.activeElement === mainPrompt,
          mainVal: mainPrompt?.value || "",
          selStart: mainPrompt?.selectionStart ?? -1,
          selEnd: mainPrompt?.selectionEnd ?? -1
        };
      })()`);
          assert.equal(focusAfterSideOpt.activeIsMain, true, "[PC][R3-BUG4] 侧边面板异步优化完成后绝不得从主面板输入框抢走焦点");
          assert.equal(focusAfterSideOpt.mainVal, "主区输入不变", "[PC][R3-BUG4] 侧边面板异步优化不得改写主面板输入框文本");
          assert.deepEqual(
            [focusAfterSideOpt.selStart, focusAfterSideOpt.selEnd],
            [1, 4],
            "[PC][R3-BUG4] 侧边面板异步优化不得破坏主面板非折叠选区 [1, 4]",
          );
          mock.state.onOptimizeAction = null;

          // [R2-BUG05] 双面板诊断零分发异常与零订阅异常
          const diagBeforeLogout = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const model = await import("/features/conversation/session-model.js");
        const cap = await import("/features/session/capabilities.js");
        const st = await import("/core/state.js");
        const scope = cap.privateInputScope(st.session);
        const mp = reg.getMainConversationPane();
        return {
          scope,
          dispatchErrors: mp?.getDiagnostics?.()?.dispatchErrors?.length ?? -1,
          subscriberErrors: mp?.getDiagnostics?.()?.subscriberErrors?.length ?? -1,
          mainLease: model.getSessionLeaseCount(scope, ${JSON.stringify(PARENT_ID)}),
          sideLease: model.getSessionLeaseCount(scope, ${JSON.stringify(CODEX_PARITY_ID)}),
        };
      })()`);
          assert.equal(diagBeforeLogout.dispatchErrors, 0, "[PC][R2-BUG05] 双面板事件分发不得产生异常");
          assert.equal(diagBeforeLogout.subscriberErrors, 0, "[PC][R2-BUG05] SessionModel 订阅不得产生异常");
          assert.ok(diagBeforeLogout.mainLease >= 1 && diagBeforeLogout.sideLease >= 1, "[PC][R1-BUG3] 登出前主/侧面板均应持有租约");

          // [R2-BUG08] visibilitychange(hidden) 中断在途读取
          let abortedOnHide = false;
          mock.state.onReadHistory = async () => {
            await new Promise(resolve => setTimeout(resolve, 600));
            return null;
          };
          const hidAborted = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const side = reg.getSideConversationPanes()[0];
        const main = reg.getMainConversationPane();
        const pSide = side?.loadHistory?.(false);
        const pMain = main?.loadHistory?.(false);
        await new Promise(r => setTimeout(r, 40));
        const inFlightBefore = side?.hasInFlightRead?.() === true;
        const mainInFlightBefore = main?.hasInFlightRead?.() === true;
        side?.handlePageVisibilityChange?.(false);
        main?.abortReads?.("页面进入后台");
        const inFlightAfter = side?.hasInFlightRead?.() === true;
        const mainInFlightAfter = main?.hasInFlightRead?.() === true;
        await Promise.allSettled([pSide, pMain]);
        return { inFlightBefore, inFlightAfter, mainInFlightBefore, mainInFlightAfter };
      })()`);
          assert.equal(hidAborted.inFlightBefore, true, "[PC][R2-BUG08] 切后台前侧边必须确有在途读取");
          assert.equal(hidAborted.mainInFlightBefore, true, "[PC][R2-BUG08] 切后台前主面板必须确有在途读取");
          abortedOnHide = !hidAborted.inFlightAfter && !hidAborted.mainInFlightAfter;
          assert.equal(abortedOnHide, true, "[PC][R2-BUG08] 页面进入后台时必须中止主/侧全部在途读取");
          mock.state.onReadHistory = null;

          // [R1-BUG3] + [R3-BUG3] + [M2] 给主面板与侧边面板分别添加图片附件，验证实例级内存隔离后再触发未授权登出（remote/unauthorized）
          await h.attachTinyImageToPane(mainSel, "main-pic.png");
          const attIsolationMid = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const main = reg.getMainConversationPane();
        const side = reg.getSideConversationPanes()[0];
        return {
          mainMem: main?.attachments?.snapshot?.().map(x => x.name) || [],
          sideMem: side?.attachments?.snapshot?.().map(x => x.name) || [],
          sameController: Boolean(main?.attachments && main.attachments === side?.attachments),
        };
      })()`);
          assert.equal(attIsolationMid.sameController, false, "[PC][M2] 主面板与侧边面板必须持有独立的附件控制器实例");
          assert.deepEqual(attIsolationMid.mainMem, ["main-pic.png"], "[PC][M2] 给主面板添加附件后主面板内存快照应仅含 main-pic.png");
          assert.deepEqual(attIsolationMid.sideMem, [], "[PC][M2] 给主面板添加附件绝不得泄漏到侧边面板");
          await h.attachTinyImageToPane(sideSel, "side-pic.png");
          const attIsolationBoth = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const main = reg.getMainConversationPane();
        const side = reg.getSideConversationPanes()[0];
        window.__m2MainAttCtrl = main?.attachments || null;
        window.__m2SideAttCtrl = side?.attachments || null;
        return {
          mainMem: main?.attachments?.snapshot?.().map(x => x.name) || [],
          sideMem: side?.attachments?.snapshot?.().map(x => x.name) || [],
        };
      })()`);
          assert.deepEqual(attIsolationBoth.mainMem, ["main-pic.png"], "[PC][M2] 给侧边添加附件绝不得污染主面板附件列表");
          assert.deepEqual(attIsolationBoth.sideMem, ["side-pic.png"], "[PC][M2] 侧边附件内存快照应仅含 side-pic.png");

          mock.state.authenticated = false;
          mock.pushEvent({ method: "remote/unauthorized", params: {} });
          await h.waitFor(`(async () => {
        const model = await import("/features/conversation/session-model.js");
        const m = model.getSessionLeaseCount(${JSON.stringify(diagBeforeLogout.scope)}, ${JSON.stringify(PARENT_ID)});
        const s = model.getSessionLeaseCount(${JSON.stringify(diagBeforeLogout.scope)}, ${JSON.stringify(CODEX_PARITY_ID)});
        return m === 0 && s === 0;
      })()`);
          const afterLogout = await cdp.eval(`(async () => {
        const ls = await import("/features/conversation/live-store.js");
        return {
          mainAtts: document.querySelectorAll(${JSON.stringify(`${mainSel} .composer-attachment, ${mainSel} .attachment-item`)}).length,
          sideAtts: document.querySelectorAll(${JSON.stringify(`${sideSel} .composer-attachment, ${sideSel} .attachment-item`)}).length,
          mainMemAfter: window.__m2MainAttCtrl?.snapshot?.().length ?? -1,
          sideMemAfter: window.__m2SideAttCtrl?.snapshot?.().length ?? -1,
          dockHidden: document.querySelector(".workspace-reader")?.hidden !== false,
          liveStoreCount: ls.liveThreadStoreCount(${JSON.stringify(diagBeforeLogout.scope)}),
        };
      })()`);
          assert.equal(afterLogout.mainAtts, 0, "[PC][R3-BUG3] 登出后主面板附件 DOM 必须清零");
          assert.equal(afterLogout.sideAtts, 0, "[PC][R3-BUG3] 登出后侧边面板附件 DOM 必须清零");
          assert.equal(afterLogout.mainMemAfter, 0, "[PC][M2] 登出后主面板附件控制器内存快照必须清零");
          assert.equal(afterLogout.sideMemAfter, 0, "[PC][M2] 登出后侧边面板附件控制器内存快照必须清零");
          assert.equal(afterLogout.dockHidden, true, "[PC][R2-BUG08] 登出/授权失效后必须释放侧边标签面板");
          assert.equal(afterLogout.liveStoreCount, 0, "[PC][4A-P1-4] 登出销毁面板绝不得将敏感会话复活写回 liveStore");
          assert.equal(cdp.exceptions.length, 0, `[PC] Suite 7A 不得有异常：${cdp.exceptions.join(" | ")}`);

          // --- 7B. 手机宽度（390×844）登出清租约与清附件 ---
          mock.resetThreads();
          await h.bootPage(MATRIX_TARGETS[2]);
          const mobMainSel = await h.openThreadInTarget(MATRIX_TARGETS[2], PARENT_ID, "父会话初始正文");
          const mobScope = await cdp.eval(`(async () => {
        const cap = await import("/features/session/capabilities.js");
        const st = await import("/core/state.js");
        return cap.privateInputScope(st.session);
      })()`);
          await h.attachTinyImageToPane(mobMainSel, "mobile-pic.png");
          mock.state.authenticated = false;
          mock.pushEvent({ method: "remote/unauthorized", params: {} });
          await h.waitFor(`(async () => {
        const model = await import("/features/conversation/session-model.js");
        return model.getSessionLeaseCount(${JSON.stringify(mobScope)}, ${JSON.stringify(PARENT_ID)}) === 0;
      })()`);
          const mobAtts = await cdp.eval(
            `document.querySelectorAll(${JSON.stringify(`${mobMainSel} .composer-attachment, ${mobMainSel} .attachment-item`)}).length`,
          );
          assert.equal(mobAtts, 0, "[Mobile][R3-BUG3] 手机端登出后主面板附件必须清零");
          assert.equal(cdp.exceptions.length, 0, `[Mobile] Suite 7B 不得有异常：${cdp.exceptions.join(" | ")}`);
        },
      );

    if (shouldRun("Suite8"))
      await t.test("[M1] 临时侧边 404 过期保留正文并可续读历史，持久侧边 503 notLoaded 不误判过期（PC/手机真浏览器回归）", async () => {
        // --- 8A. PC 侧边面板：活跃临时侧边遇中文 404 进过期态、保留已有正文并可续读历史 ---
        mock.resetThreads();
        mock.state.threads.get(CODEX_PARITY_ID).ephemeral = true;
        await h.bootPage(MATRIX_TARGETS[1]);
        const sideSel = await h.openThreadInTarget(MATRIX_TARGETS[1], CODEX_PARITY_ID, "保留基底消息");
        await h.setPromptText(sideSel, "过期前保留草稿");
        mock.state.onReadThread = body =>
          body.threadId === CODEX_PARITY_ID ? { status: 404, body: { ok: false, message: "会话已关闭或不存在" } } : null;
        await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const side = reg.getSideConversationPanes()[0];
        await side?.reloadThread?.();
      })()`);
        await h.waitFor(`(() => {
        const b = document.querySelector(${JSON.stringify(`${sideSel} .side-thread-expired-banner`)});
        return Boolean(b && !b.hidden);
      })()`);
        const afterExpire = await cdp.eval(`(() => {
        const root = document.querySelector(${JSON.stringify(sideSel)});
        const form = root?.querySelector("form");
        const banner = root?.querySelector(".side-thread-expired-banner");
        const text = root?.querySelector(".messages")?.textContent || "";
        const draftVal = root?.querySelector(".prompt-editor")?.value || "";
        return {
          formHidden: form?.hidden === true,
          bannerVisible: Boolean(banner && !banner.hidden),
          hasPrevText: text.includes("保留基底消息"),
          draftVal,
        };
      })()`);
        assert.equal(afterExpire.formHidden, true, "[PC][M1] 临时侧边 404 过期后输入框必须隐藏");
        assert.equal(afterExpire.bannerVisible, true, "[PC][M1] 临时侧边 404 过期后必须显示过期横幅");
        assert.equal(afterExpire.hasPrevText, true, "[PC][M1] 临时侧边 404 过期不得清除已保留正文");
        assert.equal(afterExpire.draftVal, "过期前保留草稿", "[PC][M1] 临时侧边 404 过期必须保留未发送草稿");

        // 过期后仍可续读服务保留的新历史
        mock.state.onReadThread = null;
        mock.state.threads.get(CODEX_PARITY_ID).turns.push({
          id: "ephem-late-turn",
          status: "completed",
          items: [{ id: "ephem-late-msg", type: "agentMessage", status: "completed", text: "过期后补读到的最终回复" }],
        });
        await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const side = reg.getSideConversationPanes()[0];
        await side?.loadHistory?.(false);
      })()`);
        await h.waitFor(
          `(document.querySelector(${JSON.stringify(`${sideSel} .messages`)})?.textContent || "").includes("过期后补读到的最终回复")`,
        );

        // --- 8B. PC 侧边面板：持久侧边 503 thread not loaded 绝不误判过期 ---
        mock.resetThreads();
        await h.bootPage(MATRIX_TARGETS[1]);
        const persistSel = await h.openThreadInTarget(MATRIX_TARGETS[1], CODEX_PARITY_ID, "保留基底消息");
        mock.state.onReadHistory = body =>
          body.threadId === CODEX_PARITY_ID ? { status: 503, body: { ok: false, message: `thread not loaded: ${CODEX_PARITY_ID}` } } : null;
        await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const side = reg.getSideConversationPanes()[0];
        await side?.loadHistory?.(false);
      })()`);
        const afterPersist503 = await cdp.eval(`(() => {
        const root = document.querySelector(${JSON.stringify(persistSel)});
        const form = root?.querySelector("form");
        const banner = root?.querySelector(".side-thread-expired-banner");
        const text = root?.querySelector(".messages")?.textContent || "";
        return { formHidden: form?.hidden === true, bannerHidden: banner ? banner.hidden === true : true, hasPrevText: text.includes("保留基底消息") };
      })()`);
        assert.equal(afterPersist503.formHidden, false, "[PC][M1] 持久侧边 503 notLoaded 不得隐藏输入框");
        assert.equal(afterPersist503.bannerHidden, true, "[PC][M1] 持久侧边 503 notLoaded 不得显示过期横幅");
        assert.equal(afterPersist503.hasPrevText, true, "[PC][M1] 持久侧边 503 notLoaded 必须保留正文");
        mock.state.onReadHistory = null;

        // --- 8C. 手机宽度：整页临时侧边收到 404 进入过期态、隐藏 #composer 并保留正文 ---
        mock.resetThreads();
        mock.state.threads.get(CODEX_PARITY_ID).ephemeral = true;
        await h.bootPage(MATRIX_TARGETS[3]);
        const mobSideSel = await h.openThreadInTarget(MATRIX_TARGETS[3], CODEX_PARITY_ID, "保留基底消息");
        mock.state.onReadThread = body =>
          body.threadId === CODEX_PARITY_ID ? { status: 404, body: { ok: false, message: "会话已关闭或不存在" } } : null;
        await cdp.eval(`(async () => {
        const hist = await import("/features/conversation/history.js");
        await hist.reloadThread();
      })()`);
        await h.waitFor(`document.querySelector("#side-thread-expired")?.hidden === false`);
        const mobExpired = await cdp.eval(`(() => ({
        composerHidden: document.querySelector("#composer")?.hidden === true,
        bannerVisible: document.querySelector("#side-thread-expired")?.hidden === false,
        hasPrevText: (document.querySelector(${JSON.stringify(`${mobSideSel} .messages, #messages`)})?.textContent || "").includes("保留基底消息"),
      }))()`);
        assert.equal(mobExpired.composerHidden, true, "[Mobile][M1] 手机整页临时侧边 404 过期后 #composer 必须隐藏");
        assert.equal(mobExpired.bannerVisible, true, "[Mobile][M1] 手机整页临时侧边 404 过期后必须显示过期提示");
        assert.equal(mobExpired.hasPrevText, true, "[Mobile][M1] 手机整页临时侧边 404 过期不得清除已保留正文");
        mock.state.onReadThread = null;
        assert.equal(cdp.exceptions.length, 0, `[M1] Suite 8 不得有异常：${cdp.exceptions.join(" | ")}`);
      });

    if (shouldRun("Suite9"))
      await t.test("[M2] 主会话 6 字段单源态、侧栏点击自动聚焦、跨面板选区保护、新建草稿键隔离与用量浮层内部交互回归", async () => {
        mock.resetThreads();
        await h.bootPage(MATRIX_TARGETS[0]);

        // --- 9A. PC 侧栏真实点击切换会话 -> 主面板输入框自动聚焦（验证 M2-P0-5 canPaneTakeFocus 不拦截侧栏按钮） ---
        // 先切到另一会话，避免跨用例 IndexedDB 的 last-view 缓存让目标会话已处于选中态而落入“同会话再点不切焦点”快速路径。
        await h.openThreadInTarget(MATRIX_TARGETS[0], OTHER_THREAD_ID, "无关会话初始文本");
        const rowSel = `#sidebar-content .thread-row[data-thread-id=${JSON.stringify(PARENT_ID)}]`;
        await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(rowSel)}))`);
        await cdp.clickSelector(rowSel);
        await h.waitFor(`(() => {
        const main = document.querySelector("main.conversation");
        const prompt = main?.querySelector(".prompt-editor");
        return Boolean(main?.dataset.threadId === ${JSON.stringify(PARENT_ID)} && prompt && document.activeElement === prompt);
      })()`);

        // --- 9B. 主会话 6 字段单源态：模型菜单改选同步到 readMainComposerState + 目标与定时互斥 + 新建草稿键含实例/后端 ---
        const mainSel = await h.openThreadInTarget(MATRIX_TARGETS[0], PARENT_ID, "父会话初始正文");
        await cdp.clickSelector(`${mainSel} .model-button`);
        await h.waitFor(
          `!document.querySelector(${JSON.stringify(`${mainSel} .model-settings`)})?.hidden && document.querySelectorAll(${JSON.stringify(`${mainSel} .model-settings .model-option`)}).length >= 2`,
        );
        await cdp.clickSelector(`${mainSel} .model-settings button[data-choice-key="model:gpt-5.4-mini"]`);
        const singleSourceModel = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const main = reg.getMainConversationPane();
        const view = reg.readMainComposerState();
        return {
          paneModel: main?.composer?.state?.selectedModel || "",
          viewModel: view.selectedModel,
          paneVer: main?.composer?.state?.modelChoiceVersion ?? -1,
          viewVer: view.modelChoiceVersion,
        };
      })()`);
        assert.equal(singleSourceModel.paneModel, "gpt-5.4-mini", "[M2-P0-1] 选模型后主面板 state.selectedModel 应立即更新");
        assert.equal(singleSourceModel.viewModel, "gpt-5.4-mini", "[M2-P0-1] readMainComposerState().selectedModel 必须与主面板单源一致");
        assert.equal(singleSourceModel.viewVer, singleSourceModel.paneVer, "[M2-P0-1] modelChoiceVersion 必须单源一致");
        assert.ok(singleSourceModel.viewVer >= 1, "[M2-P0-1] 选模型后 modelChoiceVersion 应递增");

        // 目标模式与定时发送互斥（验证 scheduled-message.js 读单源 selectedGoal 拦截打开弹窗）
        const goalScheduleExclusion = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const sched = await import("/features/composer/scheduled-message.js");
        const main = reg.getMainConversationPane();
        main.composer.state.selectedGoal = "goal-parity-1";
        sched.openScheduledMessagePicker();
        const blockedWhenGoal = !document.querySelector("#scheduled-send-dialog")?.open;
        main.composer.state.selectedGoal = null;
        const futureMs = Date.now() + 3600_000;
        main.composer.state.selectedScheduledAt = futureMs;
        sched.openScheduledMessagePicker();
        const openedWhenNoGoal = document.querySelector("#scheduled-send-dialog")?.open === true;
        document.querySelector("#scheduled-send-dialog")?.close?.();
        main.composer.state.selectedScheduledAt = null;
        return { blockedWhenGoal, openedWhenNoGoal };
      })()`);
        assert.equal(
          goalScheduleExclusion.blockedWhenGoal,
          true,
          "[M2-P0-1] 目标模式激活时 scheduled-message.js 必须读到主面板单源 selectedGoal 并阻止定时弹窗",
        );
        assert.equal(goalScheduleExclusion.openedWhenNoGoal, true, "[M2-P0-1] 取消目标模式后定时发送弹窗可正常打开");

        // --- 9C. 非聚焦面板直接调 setPromptSelection 不篡改聚焦面板 [1, 4] 非折叠选区（M2-P1-13） ---
        const sideSel = await h.openThreadInTarget(MATRIX_TARGETS[1], CODEX_PARITY_ID, "保留基底消息");
        await h.setPromptText(mainSel, "main-alpha");
        await h.setPromptText(sideSel, "abcdef");
        const selectionGuard = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const editor = await import("/features/composer/prompt-editor.js");
        const main = reg.getMainConversationPane();
        const side = reg.getSideConversationPanes()[0];
        const mp = main.refs.prompt;
        const sp = side.refs.prompt;
        // 聚焦侧边面板并建立非折叠选区 [1, 4] ("bcd")
        sp.focus();
        reg.setFocusedConversationPane(side);
        editor.setPromptSelection(sp, 1, 4);
        const beforeText = window.getSelection()?.toString() || "";
        // 对非聚焦的主面板直接调用 setPromptSelection，必须被拦截且不破坏侧边选区
        editor.setPromptSelection(mp, 0, 4);
        const afterSideText = window.getSelection()?.toString() || "";
        const activeStillSide = document.activeElement === sp;
        // 反方向：聚焦主面板并建立 [1, 5] ("ain-")，对非聚焦侧边调用 setPromptSelection
        mp.focus();
        reg.setFocusedConversationPane(main);
        editor.setPromptSelection(mp, 1, 5);
        const beforeMainText = window.getSelection()?.toString() || "";
        editor.setPromptSelection(sp, 0, 3);
        const afterMainText = window.getSelection()?.toString() || "";
        const activeStillMain = document.activeElement === mp;
        return { beforeText, afterSideText, activeStillSide, beforeMainText, afterMainText, activeStillMain };
      })()`);
        assert.equal(selectionGuard.beforeText, "bcd", "[M2-P1-13] 前置：侧边面板选区应为 bcd");
        assert.equal(selectionGuard.afterSideText, "bcd", "[M2-P1-13] 主面板非聚焦调用 setPromptSelection 不得篡改侧边面板非折叠选区");
        assert.equal(selectionGuard.activeStillSide, true, "[M2-P1-13] 侧边焦点应保持不变");
        assert.equal(selectionGuard.beforeMainText, "ain-", "[M2-P1-13] 前置：主面板选区应为 ain-");
        assert.equal(selectionGuard.afterMainText, "ain-", "[M2-P1-13] 侧边非聚焦调用 setPromptSelection 不得篡改主面板非折叠选区");
        assert.equal(selectionGuard.activeStillMain, true, "[M2-P1-13] 主面板焦点应保持不变");

        // --- 9D. 新建会话统一共用单一草稿键 $new（对齐 Codex App 方案 B，切换实例保留正文与附件） ---
        const newDraftIsolation = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const sel = await import("/features/conversation/selection.js");
        const nc = await import("/features/composer/new-chat.js");
        const theme = await import("/features/appearance/theme.js");
        theme.appearance.sessionInstances = { ...(theme.appearance.sessionInstances || {}), "codex:local": true, "claude:local": true };
        await sel.startNewChat("proj-parity", { focus: false });
        const main = reg.getMainConversationPane();
        const codexKey = main.composer.draftKey();
        nc.setCreationBackend("claude:local");
        const claudeKey = main.composer.draftKey();
        return { codexKey, claudeKey };
      })()`);
        assert.equal(newDraftIsolation.codexKey, "$new", "[M2-P0-2] Codex 新建草稿键应统一为单一 $new（方案 B）");
        assert.equal(newDraftIsolation.claudeKey, "$new", "[M2-P0-2] 切换 Claude 实例后新建草稿键保持单一 $new 以继承正文与附件");

        // --- 9E. Claude 用量浮层点击内部节点不误关，按 Esc 关闭并归还焦点（验证 M2-P0-7） ---
        await h.openThreadInTarget(MATRIX_TARGETS[0], CLAUDE_PARENT_ID, "Claude 父会话正文");
        await h.waitFor(`(() => {
        const btn = document.getElementById("claude-usage");
        return Boolean(btn && !btn.hidden);
      })()`);
        await cdp.clickSelector("#claude-usage");
        await h.waitFor(`Boolean(document.getElementById("claude-usage-tooltip"))`);
        const tipInteraction = await cdp.eval(`(async () => {
        const usage = await import("/features/composer/claude-usage.js");
        const tipNode = usage.claudeUsageState?.tip?.node || document.getElementById("claude-usage-tooltip");
        if (!tipNode) return { opened: false };
        // 在浮层内部派发真实冒泡 pointerdown（触发 overlay-coordinator 的 outside-click 判定）
        const inner = tipNode.querySelector("button, strong, span, div") || tipNode;
        inner.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true, pointerId: 1, button: 0 }));
        const stillOpenAfterInsideClick = Boolean(usage.claudeUsageState?.tip?.node?.isConnected);
        // 派发 Escape 键关闭并检查焦点归还到 #claude-usage
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        const closedAfterEsc = !usage.claudeUsageState?.tip;
        const focusReturned = document.activeElement === document.getElementById("claude-usage");
        return { opened: true, stillOpenAfterInsideClick, closedAfterEsc, focusReturned };
      })()`);
        assert.equal(tipInteraction.opened, true, "[M2-P0-7] Claude 用量浮层应成功打开");
        assert.equal(tipInteraction.stillOpenAfterInsideClick, true, "[M2-P0-7] 点击 Claude 用量浮层内部元素不得误关闭浮层");
        assert.equal(tipInteraction.closedAfterEsc, true, "[M2-P0-7] 按 Escape 应关闭 Claude 用量浮层");
        assert.equal(tipInteraction.focusReturned, true, "[M2-P0-7] 按 Escape 关闭后焦点应归还至 #claude-usage");

        // --- 9F. PC 快捷键 Ctrl+Alt+S 创建侧边会话 & 点击侧边标签自动切换焦点 + 加载期间交互取消不迟到抢焦 ---
        await h.openThreadInTarget(MATRIX_TARGETS[0], PARENT_ID, "父会话初始正文");
        const createdSideId = "side-shortcut-focus-1";
        const canceledSideId = "side-shortcut-cancel-2";
        let createSeq = 0;
        let releaseDelayedSideRead = null;
        let delayedSideReadReached = null;
        const delayedSideReadReachedPromise = new Promise(resolve => {
          delayedSideReadReached = resolve;
        });
        const holdDelayedSideRead = new Promise(resolve => {
          releaseDelayedSideRead = resolve;
        });
        mock.state.onAction = async (actionName, body, requestId) => {
          if (actionName !== "createSideThread") return null;
          createSeq += 1;
          const nextId = createSeq === 1 ? createdSideId : canceledSideId;
          const entry = {
            id: nextId,
            title: "新建侧边会话",
            viewKind: "side",
            parentThreadId: body.threadId || PARENT_ID,
            backend: "codex",
            instanceId: "codex:local",
            cwd: "/workspace/parity",
            model: body.model || "gpt-5.4",
            reasoningEffort: body.reasoningEffort || "medium",
            status: { type: "idle" },
            hasUnreadTurn: false,
            readOnly: false,
            ephemeral: true,
            sideHistoryVersion: 1,
            capabilities: { subagents: false, sideThreads: true, goalComposer: false, compact: true },
            turns: [],
          };
          mock.state.threads.set(nextId, entry);
          return {
            status: 200,
            body: {
              requestId,
              state: "completed",
              result: {
                ok: true,
                parentThreadId: entry.parentThreadId,
                threadId: nextId,
                thread: { id: nextId, title: entry.title, ephemeral: true, viewKind: "side", parentThreadId: entry.parentThreadId },
              },
            },
          };
        };
        mock.state.onReadThread = async body => {
          if (body?.threadId === canceledSideId) {
            delayedSideReadReached?.();
            await holdDelayedSideRead;
          }
          return null;
        };
        try {
          // 1) 主会话编辑区获焦时按 Ctrl+Alt+S，创建完成并加载就绪后焦点自动切入新建侧边编辑区
          await cdp.clickSelector("main.conversation .prompt-editor");
          await h.waitFor(`document.activeElement === document.querySelector("main.conversation .prompt-editor")`);
          await cdp.send("Input.dispatchKeyEvent", {
            type: "keyDown",
            modifiers: 3, // Alt (1) + Ctrl (2)
            key: "s",
            code: "KeyS",
            windowsVirtualKeyCode: 83,
            nativeVirtualKeyCode: 83,
          });
          await cdp.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            modifiers: 3,
            key: "s",
            code: "KeyS",
            windowsVirtualKeyCode: 83,
            nativeVirtualKeyCode: 83,
          });
          const createdSideSel = `.workspace-reader-views .conversation-pane[data-pane-mode="side"][data-thread-id=${JSON.stringify(createdSideId)}]`;
          await h.waitFor(`(() => {
          const prompt = document.querySelector(${JSON.stringify(`${createdSideSel} .prompt-editor`)});
          return Boolean(prompt && !prompt.disabled && document.activeElement === prompt);
        })()`);
          const afterShortcut = await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const sidePrompt = document.querySelector(${JSON.stringify(`${createdSideSel} .prompt-editor`)});
          const focused = reg.getFocusedConversationPane();
          return {
            activeIsSidePrompt: document.activeElement === sidePrompt,
            focusedMode: focused?.mode || "",
            focusedThreadId: focused?.threadId || "",
          };
        })()`);
          assert.equal(afterShortcut.activeIsSidePrompt, true, "[9F] Ctrl+Alt+S 创建侧边会话后焦点必须自动落入侧边编辑区");
          assert.equal(afterShortcut.focusedMode, "side", "[9F] 侧边编辑区获焦后活动面板必须同步为 side");
          assert.equal(afterShortcut.focusedThreadId, createdSideId, "[9F] 活动面板 threadId 必须指向新建侧边会话");

          // 2) 在侧边输入草稿后点回主会话编辑区，再点击该侧边标签，焦点必须切回侧边编辑区且光标位于末尾
          await h.setPromptText(createdSideSel, "继续编辑草稿");
          await cdp.clickSelector("main.conversation .prompt-editor");
          await h.waitFor(`document.activeElement === document.querySelector("main.conversation .prompt-editor")`);
          await cdp.clickSelector(".workspace-reader-tabs .workspace-reader-tab.selected .workspace-reader-tab-select");
          await h.waitFor(`(() => {
          const prompt = document.querySelector(${JSON.stringify(`${createdSideSel} .prompt-editor`)});
          return Boolean(prompt && document.activeElement === prompt);
        })()`);
          const afterTabClick = await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const editor = await import("/features/composer/prompt-editor.js");
          const sidePrompt = document.querySelector(${JSON.stringify(`${createdSideSel} .prompt-editor`)});
          const sel = editor.promptSelection(sidePrompt);
          return {
            activeIsSidePrompt: document.activeElement === sidePrompt,
            focusedThreadId: reg.getFocusedConversationPane()?.threadId || "",
            start: sel?.start ?? -1,
            end: sel?.end ?? -1,
            len: editor.promptPlainText(sidePrompt).length,
          };
        })()`);
          assert.equal(afterTabClick.activeIsSidePrompt, true, "[9F] 主会话聚焦时点击侧边标签必须切焦至侧边编辑区");
          assert.equal(afterTabClick.focusedThreadId, createdSideId, "[9F] 点击侧边标签后活动面板应更新为对应侧边");
          assert.equal(afterTabClick.start, afterTabClick.len, "[9F] 侧边编辑区含草稿时切焦后光标必须位于末尾");
          assert.equal(afterTabClick.end, afterTabClick.len, "[9F] 侧边编辑区含草稿时切焦后应保持折叠末尾光标");

          // 3) 侧边加载等待期间用户主动点回主会话编辑区，取消延迟聚焦后不得迟到抢焦
          await cdp.clickSelector("main.conversation .prompt-editor");
          await h.waitFor(`document.activeElement === document.querySelector("main.conversation .prompt-editor")`);
          await cdp.send("Input.dispatchKeyEvent", {
            type: "keyDown",
            modifiers: 3,
            key: "s",
            code: "KeyS",
            windowsVirtualKeyCode: 83,
            nativeVirtualKeyCode: 83,
          });
          await cdp.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            modifiers: 3,
            key: "s",
            code: "KeyS",
            windowsVirtualKeyCode: 83,
            nativeVirtualKeyCode: 83,
          });
          await delayedSideReadReachedPromise;
          await cdp.clickSelector("main.conversation .prompt-editor");
          releaseDelayedSideRead?.();
          const canceledSideSel = `.workspace-reader-views .conversation-pane[data-pane-mode="side"][data-thread-id=${JSON.stringify(canceledSideId)}]`;
          await h.waitFor(`(() => {
          const prompt = document.querySelector(${JSON.stringify(`${canceledSideSel} .prompt-editor`)});
          return Boolean(prompt && !prompt.disabled);
        })()`);
          const afterCancelWait = await cdp.eval(`(async () => {
          await new Promise(r => setTimeout(r, 60));
          const mainPrompt = document.querySelector("main.conversation .prompt-editor");
          return { activeStillMain: document.activeElement === mainPrompt };
        })()`);
          assert.equal(afterCancelWait.activeStillMain, true, "[9F] 等待侧边加载期间用户点击主编辑区后，侧边就绪不得迟到抢焦");
        } finally {
          releaseDelayedSideRead?.();
          mock.state.onAction = null;
          mock.state.onReadThread = null;
        }
        assert.equal(cdp.exceptions.length, 0, `[M2] Suite 9 不得有异常：${cdp.exceptions.join(" | ")}`);
      });

    // =========================================================================
    // [M4-10A] 跨 epoch 迟到快照（事件和回执各一次）：排队区不变，并触发一次权威重读（主/侧 × PC/手机）
    // =========================================================================
    if (shouldRun("Suite10") || shouldRun("Suite10A"))
      await t.test("[M4-10A] 跨 epoch 迟到快照（事件与回执各一次）：排队区不变并触发一次权威重读（主/侧 × PC/手机）", async () => {
        for (const target of MATRIX_TARGETS) {
          mock.resetThreads();
          const entry = mock.state.threads.get(CODEX_PARITY_ID);
          entry.queueEpoch = "ep-live";
          entry.queueRevision = 5;
          entry.queuedMessages = [{ id: "q-keep-1", text: "当前权威排队消息", submission: { status: "queued" } }];
          entry.queuedEdits = [];
          await h.bootPage(target);
          const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
          await h.waitFor(
            `(document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "").includes("当前权威排队消息")`,
          );

          // 1) 事件路径：推送跨 epoch 迟到 thread/queue/changed；先挂起权威 /api/read/queue，
          // 在权威响应返回之前断言排队区与 liveStore 未被错 epoch 覆写（杜绝假阳性盲区），再放行并校验总调用次数严格等于 1。
          const readQueueCountBeforeEv = mock.apiLog.filter(
            x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID,
          ).length;
          let releaseEvQueueRead = null;
          const holdEvQueueRead = new Promise(resolve => {
            releaseEvQueueRead = resolve;
          });
          mock.state.onReadQueue = async body => {
            if (body.threadId === CODEX_PARITY_ID) await holdEvQueueRead;
            return null;
          };
          mock.pushEvent({
            method: "thread/queue/changed",
            params: {
              threadId: CODEX_PARITY_ID,
              queueEpoch: "ep-stale-ev",
              queueRevision: 99,
              queuedMessages: [{ id: "q-stale-ev", text: "迟到事件错epoch", submission: { status: "queued" } }],
              queuedEdits: [],
            },
          });
          const evDeadline = Date.now() + 5000;
          let evReloadDelta = 0;
          while (Date.now() < evDeadline) {
            evReloadDelta =
              mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length - readQueueCountBeforeEv;
            if (evReloadDelta >= 1) break;
            await new Promise(resolve => setTimeout(resolve, 30));
          }
          assert.equal(evReloadDelta, 1, `[${target.label}][M4-10A] 跨 epoch 事件必须立即触发权威 /api/read/queue`);
          // 在权威 /api/read/queue 尚未返回前先检查 DOM/pane/liveStore，证明绝没有先覆写再拉回
          const beforeEvRelease = await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const storeMod = await import("/features/conversation/live-store.js");
          const cap = await import("/features/session/capabilities.js");
          const st = await import("/core/state.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          const root = document.querySelector(${JSON.stringify(rootSel)});
          const queueText = (root?.querySelector(".queued-area, #queued-area")?.textContent || "").trim();
          const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
          return {
            queueText,
            paneIds: (pane?.state?.thread?.queuedMessages || []).map(m => m.id),
            paneEpoch: pane?.state?.queueSnapshotVersion?.queueEpoch || null,
            liveIds: (live?.thread?.queuedMessages || []).map(m => m.id),
            liveEpoch: live?.queueSnapshotVersion?.queueEpoch || null,
          };
        })()`);
          assert.equal(
            beforeEvRelease.queueText.includes("当前权威排队消息"),
            true,
            `[${target.label}][M4-10A] 权威重读返回前排队区必须保持当前权威消息`,
          );
          assert.equal(
            beforeEvRelease.queueText.includes("迟到事件错epoch"),
            false,
            `[${target.label}][M4-10A] 权威重读返回前不得写入错 epoch 文本`,
          );
          assert.deepEqual(
            beforeEvRelease.paneIds,
            ["q-keep-1"],
            `[${target.label}][M4-10A] 权威重读返回前面板排队状态不得被错 epoch 覆盖`,
          );
          assert.deepEqual(
            beforeEvRelease.liveIds,
            ["q-keep-1"],
            `[${target.label}][M4-10A] 权威重读返回前 liveStore 排队状态不得被错 epoch 覆盖`,
          );
          assert.equal(beforeEvRelease.paneEpoch, "ep-live", `[${target.label}][M4-10A] 权威重读返回前面板 queueEpoch 必须保持 ep-live`);
          releaseEvQueueRead();
          mock.state.onReadQueue = null;
          await new Promise(resolve => setTimeout(resolve, 140));
          evReloadDelta =
            mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length - readQueueCountBeforeEv;
          const afterEv = await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const storeMod = await import("/features/conversation/live-store.js");
          const cap = await import("/features/session/capabilities.js");
          const st = await import("/core/state.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          const root = document.querySelector(${JSON.stringify(rootSel)});
          const queueText = (root?.querySelector(".queued-area, #queued-area")?.textContent || "").trim();
          const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
          return {
            queueText,
            paneIds: (pane?.state?.thread?.queuedMessages || []).map(m => m.id),
            paneEpoch: pane?.state?.queueSnapshotVersion?.queueEpoch || null,
            paneRev: pane?.state?.queueSnapshotVersion?.queueRevision ?? null,
            liveIds: (live?.thread?.queuedMessages || []).map(m => m.id),
            liveEpoch: live?.queueSnapshotVersion?.queueEpoch || null,
          };
        })()`);
          assert.equal(evReloadDelta, 1, `[${target.label}][M4-10A] 跨 epoch 事件必须触发恰好 1 次权威 /api/read/queue`);
          assert.equal(
            afterEv.queueText.includes("当前权威排队消息"),
            true,
            `[${target.label}][M4-10A] 跨 epoch 事件后排队区必须保持当前权威消息`,
          );
          assert.equal(
            afterEv.queueText.includes("迟到事件错epoch"),
            false,
            `[${target.label}][M4-10A] 跨 epoch 事件不得写入错 epoch 排队文本`,
          );
          assert.deepEqual(afterEv.paneIds, ["q-keep-1"], `[${target.label}][M4-10A] 面板排队状态不得被错 epoch 事件覆盖`);
          assert.deepEqual(afterEv.liveIds, ["q-keep-1"], `[${target.label}][M4-10A] liveStore 排队状态不得被错 epoch 事件覆盖`);
          assert.equal(afterEv.paneEpoch, "ep-live", `[${target.label}][M4-10A] 面板 queueEpoch 必须保持 ep-live`);

          // 2) 回执路径：steerQueued 回执携带跨 epoch 迟到快照（同 epoch 时 steerQueued 不会额外调 /api/read/queue，仅 needsReload 时触发 1 次权威重读）
          // 同样挂起权威 /api/read/queue，先在放行前断言未被错 epoch 覆写，再放行校验严格触发 1 次。
          const readQueueCountBeforeRcpt = mock.apiLog.filter(
            x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID,
          ).length;
          let releaseRcptQueueRead = null;
          const holdRcptQueueRead = new Promise(resolve => {
            releaseRcptQueueRead = resolve;
          });
          mock.state.onReadQueue = async body => {
            if (body.threadId === CODEX_PARITY_ID) await holdRcptQueueRead;
            return null;
          };
          mock.state.onReceipt = requestId => {
            if (requestId === "rcpt-m4-cross-epoch") {
              return {
                status: 200,
                body: {
                  id: requestId,
                  requestId,
                  state: "completed",
                  result: {
                    ok: true,
                    threadId: CODEX_PARITY_ID,
                    messageId: "q-other-steer",
                    queueEpoch: "ep-stale-rcpt",
                    queueRevision: 88,
                    queuedMessages: [{ id: "q-stale-rcpt", text: "回执迟到错epoch", submission: { status: "queued" } }],
                    queuedEdits: [],
                  },
                },
              };
            }
            return null;
          };
          await cdp.eval(`(async () => {
          const st = await import("/core/state.js");
          const cap = await import("/features/session/capabilities.js");
          const store = await import("/features/conversation/pending-store.js");
          const pendingMod = await import("/features/conversation/pending.js");
          const record = {
            id: "rcpt-m4-cross-epoch",
            action: "steerQueued",
            payload: { threadId: ${JSON.stringify(CODEX_PARITY_ID)}, messageId: "q-other-steer" },
            deviceId: st.session.device.id,
            operationScope: cap.privateInputScope(st.session),
            time: Date.now()
          };
          store.savePending(record);
          await pendingMod.resolvePending(record);
        })()`);
          const rcptDeadline = Date.now() + 5000;
          let rcptReloadDelta = 0;
          while (Date.now() < rcptDeadline) {
            rcptReloadDelta =
              mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length -
              readQueueCountBeforeRcpt;
            if (rcptReloadDelta >= 1) break;
            await new Promise(resolve => setTimeout(resolve, 30));
          }
          assert.equal(rcptReloadDelta, 1, `[${target.label}][M4-10A] 跨 epoch 回执必须立即触发权威 /api/read/queue`);
          const beforeRcptRelease = await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const storeMod = await import("/features/conversation/live-store.js");
          const cap = await import("/features/session/capabilities.js");
          const st = await import("/core/state.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          const root = document.querySelector(${JSON.stringify(rootSel)});
          const queueText = (root?.querySelector(".queued-area, #queued-area")?.textContent || "").trim();
          const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
          return {
            queueText,
            paneIds: (pane?.state?.thread?.queuedMessages || []).map(m => m.id),
            liveIds: (live?.thread?.queuedMessages || []).map(m => m.id),
            paneEpoch: pane?.state?.queueSnapshotVersion?.queueEpoch || null,
          };
        })()`);
          assert.equal(
            beforeRcptRelease.queueText.includes("当前权威排队消息"),
            true,
            `[${target.label}][M4-10A] 回执权威重读返回前排队区必须保持当前权威消息`,
          );
          assert.equal(
            beforeRcptRelease.queueText.includes("回执迟到错epoch"),
            false,
            `[${target.label}][M4-10A] 回执权威重读返回前不得写入错 epoch 内容`,
          );
          assert.deepEqual(beforeRcptRelease.paneIds, ["q-keep-1"], `[${target.label}][M4-10A] 回执权威重读返回前面板排队状态必须不变`);
          assert.deepEqual(
            beforeRcptRelease.liveIds,
            ["q-keep-1"],
            `[${target.label}][M4-10A] 回执权威重读返回前 liveStore 排队状态必须不变`,
          );
          assert.equal(beforeRcptRelease.paneEpoch, "ep-live", `[${target.label}][M4-10A] 回执权威重读返回前 queueEpoch 必须保持 ep-live`);
          releaseRcptQueueRead();
          mock.state.onReadQueue = null;
          await new Promise(resolve => setTimeout(resolve, 140));
          rcptReloadDelta =
            mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length - readQueueCountBeforeRcpt;
          const afterRcpt = await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const storeMod = await import("/features/conversation/live-store.js");
          const cap = await import("/features/session/capabilities.js");
          const st = await import("/core/state.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          const root = document.querySelector(${JSON.stringify(rootSel)});
          const queueText = (root?.querySelector(".queued-area, #queued-area")?.textContent || "").trim();
          const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
          return {
            queueText,
            paneIds: (pane?.state?.thread?.queuedMessages || []).map(m => m.id),
            liveIds: (live?.thread?.queuedMessages || []).map(m => m.id),
            paneEpoch: pane?.state?.queueSnapshotVersion?.queueEpoch || null,
          };
        })()`);
          assert.equal(rcptReloadDelta, 1, `[${target.label}][M4-10A] 跨 epoch 回执必须触发恰好 1 次权威 /api/read/queue`);
          assert.equal(
            afterRcpt.queueText.includes("当前权威排队消息"),
            true,
            `[${target.label}][M4-10A] 跨 epoch 回执后排队区必须保持当前权威消息`,
          );
          assert.equal(
            afterRcpt.queueText.includes("回执迟到错epoch"),
            false,
            `[${target.label}][M4-10A] 跨 epoch 回执不得覆盖为错 epoch 内容`,
          );
          assert.deepEqual(afterRcpt.paneIds, ["q-keep-1"], `[${target.label}][M4-10A] 回执跨 epoch 后面板排队状态必须不变`);
          assert.deepEqual(afterRcpt.liveIds, ["q-keep-1"], `[${target.label}][M4-10A] 回执跨 epoch 后 liveStore 排队状态必须不变`);
          assert.equal(afterRcpt.paneEpoch, "ep-live", `[${target.label}][M4-10A] 回执跨 epoch 后 queueEpoch 必须保持 ep-live`);
          assert.equal(cdp.exceptions.length, 0, `[${target.label}][M4-10A] 不得有异常：${cdp.exceptions.join(" | ")}`);
        }
      });

    // =========================================================================
    // [M4-10B] 读取或回执更新排队、目标、权限模式后，紧接无关实时事件（thread/tokenUsage/updated）：显示不回退
    // =========================================================================
    if (shouldRun("Suite10") || shouldRun("Suite10B"))
      await t.test("[M4-10B] 更新排队、目标、权限模式后紧接无关实时事件不回退（主/侧 × PC/手机）", async () => {
        for (const target of MATRIX_TARGETS) {
          mock.resetThreads();
          mock.state.sessionPermissions = true;
          const entry = mock.state.threads.get(CODEX_PARITY_ID);
          entry.queueEpoch = "ep-norevert";
          entry.queueRevision = 1;
          entry.queuedMessages = [{ id: "q-init", text: "初始排队项", submission: { status: "queued" } }];
          entry.queuedEdits = [];
          entry.goal = null;
          entry.permissionMode = "auto";
          entry.permissionRevision = 1;
          mock.state.threads.get(PARENT_ID).permissionMode = "auto";
          mock.state.threads.get(PARENT_ID).permissionRevision = 1;

          await h.bootPage(target);
          const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
          await h.waitFor(
            `(document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "").includes("初始排队项")`,
          );

          // 1) 通过真实权威读取 /api/read/thread 更新权限模式（侧边按规范无权限按钮，经真实读取验证权限态入面板与 liveStore）
          entry.permissionMode = "full-access";
          entry.permissionRevision = 5;
          await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          await pane.reloadThread();
        })()`);

          // 2) 通过权威 /api/read/queue 更新排队
          entry.queueRevision = 2;
          entry.queuedMessages = [{ id: "q-read-new", text: "权威重读新排队", submission: { status: "queued" } }];
          await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          await pane.reloadQueue();
        })()`);
          await h.waitFor(
            `(document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "").includes("权威重读新排队")`,
          );

          // 3) 通过回执写入目标（暂停后续 /api/read/thread 直到无关实时事件派发完成，精准检验 liveStore 同步而非靠 reloadThread 掩盖）
          let releaseThreadRead = null;
          const holdThreadRead = new Promise(resolve => {
            releaseThreadRead = resolve;
          });
          mock.state.onReadThread = async body => {
            if (body.threadId === CODEX_PARITY_ID) await holdThreadRead;
            return null;
          };
          const goalObj = {
            objective: "回执写入的持久目标",
            status: "active",
            createdAt: 1700001000000,
            updatedAt: 1700001000000,
          };
          mock.state.onReceipt = requestId => {
            if (requestId === "rcpt-m4-goal-keep") {
              return {
                status: 200,
                body: {
                  id: requestId,
                  requestId,
                  state: "completed",
                  result: {
                    ok: true,
                    threadId: CODEX_PARITY_ID,
                    goalSubmission: {
                      action: "setGoal",
                      phase: "complete",
                      threadId: CODEX_PARITY_ID,
                      firstTurnAccepted: false,
                      goalSet: "succeeded",
                    },
                    goal: goalObj,
                  },
                },
              };
            }
            return null;
          };
          await cdp.eval(`(async () => {
          const st = await import("/core/state.js");
          const cap = await import("/features/session/capabilities.js");
          const store = await import("/features/conversation/pending-store.js");
          const pendingMod = await import("/features/conversation/pending.js");
          const record = {
            id: "rcpt-m4-goal-keep",
            action: "setGoal",
            payload: { threadId: ${JSON.stringify(CODEX_PARITY_ID)}, prompt: "回执写入的持久目标", goalMode: true },
            draft: { text: "回执写入的持久目标", skills: [], attachments: [], goalMode: true },
            deviceId: st.session.device.id,
            operationScope: cap.privateInputScope(st.session),
            time: Date.now()
          };
          store.savePending(record);
          await pendingMod.resolvePending(record);
        })()`);
          await h.waitFor(
            `(document.querySelector(${JSON.stringify(`${rootSel} .goal-area, ${rootSel} #goal-area`)})?.textContent || "").includes("回执写入的持久目标")`,
          );

          // 4) 紧接推送无关实时事件 thread/tokenUsage/updated（会触发 live-ingest -> pullStateFromLiveStore）
          mock.pushEvent({
            method: "thread/tokenUsage/updated",
            params: {
              threadId: CODEX_PARITY_ID,
              tokenUsage: { last: { totalTokens: 12345 }, modelContextWindow: 200000 },
            },
          });
          await new Promise(resolve => setTimeout(resolve, 180));

          const afterUnrelated = await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const storeMod = await import("/features/conversation/live-store.js");
          const cap = await import("/features/session/capabilities.js");
          const st = await import("/core/state.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          const root = document.querySelector(${JSON.stringify(rootSel)});
          const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
          return {
            queueText: (root?.querySelector(".queued-area, #queued-area")?.textContent || "").trim(),
            goalText: (root?.querySelector(".goal-area, #goal-area")?.textContent || "").trim(),
            paneQueueIds: (pane?.state?.thread?.queuedMessages || []).map(m => m.id),
            liveQueueIds: (live?.thread?.queuedMessages || []).map(m => m.id),
            paneGoal: pane?.state?.thread?.goal?.objective || null,
            liveGoal: live?.thread?.goal?.objective || null,
            panePerm: pane?.state?.thread?.permissionMode || null,
            panePermRev: pane?.state?.thread?.permissionRevision ?? null,
            livePerm: live?.thread?.permissionMode || null,
            liveTokens: live?.thread?.tokenUsage?.last?.totalTokens ?? null,
            paneTokens: pane?.state?.thread?.tokenUsage?.last?.totalTokens ?? null,
          };
        })()`);
          entry.goal = goalObj;
          entry.permissionMode = "full-access";
          entry.permissionRevision = 5;
          releaseThreadRead();
          mock.state.onReadThread = null;

          assert.equal(afterUnrelated.liveTokens, 12345, `[${target.label}][M4-10B] 前置：无关 tokenUsage 事件必须已到达 liveStore`);
          assert.equal(afterUnrelated.paneTokens, 12345, `[${target.label}][M4-10B] 前置：无关 tokenUsage 事件必须已回流到面板`);
          assert.equal(
            afterUnrelated.queueText.includes("权威重读新排队"),
            true,
            `[${target.label}][M4-10B] tokenUsage 事件后排队区显示不得回退`,
          );
          assert.deepEqual(afterUnrelated.paneQueueIds, ["q-read-new"], `[${target.label}][M4-10B] tokenUsage 事件后面板排队状态不得回退`);
          assert.deepEqual(
            afterUnrelated.liveQueueIds,
            ["q-read-new"],
            `[${target.label}][M4-10B] tokenUsage 事件后 liveStore 排队状态不得回退`,
          );
          assert.equal(
            afterUnrelated.goalText.includes("回执写入的持久目标"),
            true,
            `[${target.label}][M4-10B] tokenUsage 事件后目标区显示不得回退`,
          );
          assert.equal(afterUnrelated.paneGoal, "回执写入的持久目标", `[${target.label}][M4-10B] tokenUsage 事件后面板目标状态不得回退`);
          assert.equal(
            afterUnrelated.liveGoal,
            "回执写入的持久目标",
            `[${target.label}][M4-10B] tokenUsage 事件后 liveStore 目标状态不得回退`,
          );
          assert.equal(afterUnrelated.panePerm, "full-access", `[${target.label}][M4-10B] tokenUsage 事件后面板 permissionMode 不得回退`);
          assert.equal(afterUnrelated.panePermRev, 5, `[${target.label}][M4-10B] tokenUsage 事件后面板 permissionRevision 不得回退`);
          assert.equal(
            afterUnrelated.livePerm,
            "full-access",
            `[${target.label}][M4-10B] tokenUsage 事件后 liveStore permissionMode 不得回退`,
          );

          // 主面板（PC 与手机）额外验证真实 setPermissions 动作回执更新可见权限控件 DOM 后，紧接无关实时事件不回退
          if (target.mode === "main") {
            mock.state.onAction = (action, body, requestId) => {
              if (action === "setPermissions" && body.threadId === PARENT_ID) {
                return {
                  status: 200,
                  body: {
                    requestId,
                    state: "completed",
                    result: {
                      ok: true,
                      threadId: PARENT_ID,
                      instanceId: body.instanceId || "codex:local",
                      permissionMode: body.permissionMode,
                      permissionRevision: 6,
                    },
                  },
                };
              }
              return null;
            };
            const parentSel = await h.openThreadInTarget(target, PARENT_ID, "父会话初始正文");
            await h.waitFor(`(() => {
            const btn = document.querySelector("#permission-button");
            return Boolean(btn && !btn.hidden && btn.dataset.permissionMode === "auto");
          })()`);
            const setPermCountBefore = mock.apiLog.filter(x => x.path === "/api/action/setPermissions").length;
            // 经由真实控件 change 事件驱动 changeComposerPermissions -> mutate("setPermissions") 完整回执链路（不手调内部函数）
            await cdp.eval(`(() => {
            const btn = document.querySelector("#permission-button");
            btn.value = "full-access";
            btn.onchange?.();
          })()`);
            await h.waitFor(`(() => {
            const btn = document.querySelector("#permission-button");
            return Boolean(btn && btn.dataset.permissionMode === "full-access" && btn.dataset.saving === "false");
          })()`);
            const setPermCountAfter = mock.apiLog.filter(x => x.path === "/api/action/setPermissions").length;
            assert.equal(
              setPermCountAfter - setPermCountBefore,
              1,
              `[${target.label}][M4-10B] 权限变更必须走真实 /api/action/setPermissions 回执`,
            );
            mock.pushEvent({
              method: "thread/tokenUsage/updated",
              params: {
                threadId: PARENT_ID,
                tokenUsage: { last: { totalTokens: 54321 }, modelContextWindow: 200000 },
              },
            });
            await new Promise(resolve => setTimeout(resolve, 160));
            const permDom = await cdp.eval(`(async () => {
            const reg = await import("/core/pane-registry.js");
            const storeMod = await import("/features/conversation/live-store.js");
            const cap = await import("/features/session/capabilities.js");
            const st = await import("/core/state.js");
            const mp = reg.getMainConversationPane();
            const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(PARENT_ID)});
            const btn = document.querySelector(${JSON.stringify(`${parentSel} #permission-button`)}) || document.querySelector("#permission-button");
            return {
              domMode: btn?.dataset?.permissionMode || "",
              paneMode: mp?.state?.thread?.permissionMode || "",
              liveMode: live?.thread?.permissionMode || "",
              tokens: mp?.state?.thread?.tokenUsage?.last?.totalTokens ?? null
            };
          })()`);
            mock.state.onAction = null;
            assert.equal(permDom.tokens, 54321, `[${target.label}][M4-10B] 主会话 tokenUsage 事件必须已落地`);
            assert.equal(permDom.domMode, "full-access", `[${target.label}][M4-10B] 主会话权限按钮 DOM 在 tokenUsage 事件后不得回退`);
            assert.equal(permDom.paneMode, "full-access", `[${target.label}][M4-10B] 主会话 permissionMode 在 tokenUsage 事件后不得回退`);
            assert.equal(
              permDom.liveMode,
              "full-access",
              `[${target.label}][M4-10B] 主会话 liveStore permissionMode 在 tokenUsage 事件后不得回退`,
            );
          }
          assert.equal(cdp.exceptions.length, 0, `[${target.label}][M4-10B] 不得有异常：${cdp.exceptions.join(" | ")}`);
        }
      });

    // =========================================================================
    // [M4-10C] 5 类回执逐类比对：主侧结果一致（PC 1280×860 与手机 390×844 各跑主/侧一遍）
    // =========================================================================
    if (shouldRun("Suite10") || shouldRun("Suite10C"))
      await t.test("[M4-10C] 5 类回执逐类比对：主侧结果一致（PC 与手机各跑主/侧）", async () => {
        const viewportPairs = [
          { label: "PC(1280×860)", main: MATRIX_TARGETS[0], side: MATRIX_TARGETS[1] },
          { label: "手机(390×844)", main: MATRIX_TARGETS[2], side: MATRIX_TARGETS[3] },
        ];

        async function runFiveReceiptsOnTarget(target) {
          const outcome = {};

          // 1) queue_completed (pauseQueued -> 更新为已暂停且触发权威重读)
          {
            mock.resetThreads();
            const entry = mock.state.threads.get(CODEX_PARITY_ID);
            entry.queueEpoch = "ep-r1";
            entry.queueRevision = 1;
            entry.queuedMessages = [
              { id: "q-rcpt-1", text: "待暂停排队项", paused: false, manualPaused: false, submission: { status: "queued" } },
            ];
            entry.queuedEdits = [];
            await h.bootPage(target);
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "").includes("待暂停排队项")`,
            );
            const updatedQueue = [
              { id: "q-rcpt-1", text: "待暂停排队项", paused: true, manualPaused: true, submission: { status: "queued" } },
            ];
            entry.queueRevision = 2;
            entry.queuedMessages = updatedQueue;
            const readBefore = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length;
            mock.state.onReceipt = requestId =>
              requestId === "r-q-ok"
                ? {
                    status: 200,
                    body: {
                      id: requestId,
                      requestId,
                      state: "completed",
                      result: {
                        ok: true,
                        threadId: CODEX_PARITY_ID,
                        messageId: "q-rcpt-1",
                        queueEpoch: "ep-r1",
                        queueRevision: 2,
                        queuedMessages: updatedQueue,
                        queuedEdits: [],
                      },
                    },
                  }
                : null;
            await cdp.eval(`(async () => {
            const st = await import("/core/state.js");
            const cap = await import("/features/session/capabilities.js");
            const store = await import("/features/conversation/pending-store.js");
            const pendingMod = await import("/features/conversation/pending.js");
            const record = {
              id: "r-q-ok", action: "pauseQueued",
              payload: { threadId: ${JSON.stringify(CODEX_PARITY_ID)}, messageId: "q-rcpt-1" },
              deviceId: st.session.device.id, operationScope: cap.privateInputScope(st.session), time: Date.now()
            };
            store.savePending(record);
            await pendingMod.resolvePending(record);
          })()`);
            await h.waitFor(`(() => {
            const area = document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)});
            return Boolean(area && (area.querySelector('button[aria-label="重试此队列消息"], button[aria-label="恢复此排队消息"]') || /(重试|恢复)/.test(area.textContent || "")));
          })()`);
            await new Promise(resolve => setTimeout(resolve, 100));
            const readDelta =
              mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length - readBefore;
            const snap = await cdp.eval(`(async () => {
            const reg = await import("/core/pane-registry.js");
            const rr = await import("/features/conversation/receipt-registry.js");
            const storeMod = await import("/features/conversation/live-store.js");
            const cap = await import("/features/session/capabilities.js");
            const st = await import("/core/state.js");
            const pane = ${JSON.stringify(target.mode)} === "side"
              ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
              : reg.getMainConversationPane();
            const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
            const area = document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)});
            const hasResumeControl = Boolean(area?.querySelector('button[aria-label="重试此队列消息"], button[aria-label="恢复此排队消息"]'));
            return {
              pendingCleared: !rr.receiptById("r-q-ok"),
              hasResumeControl,
              panePaused: pane?.state?.thread?.queuedMessages?.[0]?.paused === true,
              livePaused: live?.thread?.queuedMessages?.[0]?.paused === true,
              queueRev: pane?.state?.queueSnapshotVersion?.queueRevision ?? null
            };
          })()`);
            outcome.queue_completed = { ...snap, reloadedQueue: readDelta >= 1 };
          }

          // 2) queue_failed (pauseQueued 失败 -> 清理回执并刷新权威队列)
          {
            mock.resetThreads();
            const entry = mock.state.threads.get(CODEX_PARITY_ID);
            entry.queueEpoch = "ep-r2";
            entry.queueRevision = 1;
            entry.queuedMessages = [{ id: "q-rcpt-fail", text: "即将失败清空项", paused: false, submission: { status: "queued" } }];
            entry.queuedEdits = [];
            await h.bootPage(target);
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "").includes("即将失败清空项")`,
            );
            entry.queueRevision = 2;
            entry.queuedMessages = [];
            const readBefore = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length;
            mock.state.onReceipt = requestId =>
              requestId === "r-q-fail"
                ? {
                    status: 200,
                    body: { id: requestId, requestId, state: "failed", result: { ok: false, code: 409, message: "队列项状态冲突" } },
                  }
                : null;
            await cdp.eval(`(async () => {
            const st = await import("/core/state.js");
            const cap = await import("/features/session/capabilities.js");
            const store = await import("/features/conversation/pending-store.js");
            const pendingMod = await import("/features/conversation/pending.js");
            const record = {
              id: "r-q-fail", action: "pauseQueued",
              payload: { threadId: ${JSON.stringify(CODEX_PARITY_ID)}, messageId: "q-rcpt-fail" },
              deviceId: st.session.device.id, operationScope: cap.privateInputScope(st.session), time: Date.now()
            };
            store.savePending(record);
            await pendingMod.resolvePending(record);
          })()`);
            await h.waitFor(`(() => {
            const area = document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)});
            return !area || area.hidden === true || !(area.textContent || "").includes("即将失败清空项");
          })()`);
            await new Promise(resolve => setTimeout(resolve, 100));
            const readDelta =
              mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length - readBefore;
            const snap = await cdp.eval(`(async () => {
            const reg = await import("/core/pane-registry.js");
            const rr = await import("/features/conversation/receipt-registry.js");
            const storeMod = await import("/features/conversation/live-store.js");
            const cap = await import("/features/session/capabilities.js");
            const st = await import("/core/state.js");
            const pane = ${JSON.stringify(target.mode)} === "side"
              ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
              : reg.getMainConversationPane();
            const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
            const area = document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)});
            return {
              pendingCleared: !rr.receiptById("r-q-fail"),
              areaHidden: area ? area.hidden === true : true,
              paneCount: (pane?.state?.thread?.queuedMessages || []).length,
              liveCount: (live?.thread?.queuedMessages || []).length,
              queueRev: pane?.state?.queueSnapshotVersion?.queueRevision ?? null
            };
          })()`);
            outcome.queue_failed = { ...snap, reloadedQueue: readDelta >= 1 };
          }

          // 3) send_settled (send 回执完成 -> 确认展示并刷新线程显示真实消息且不重复)
          {
            mock.resetThreads();
            const entry = mock.state.threads.get(CODEX_PARITY_ID);
            await h.bootPage(target);
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
            const readThreadBefore = mock.apiLog.filter(x => x.path === "/api/read/thread" && x.body?.threadId === CODEX_PARITY_ID).length;
            entry.turns.push({
              id: "turn-m4-settled",
              status: "completed",
              items: [
                {
                  id: "u-m4-settled",
                  type: "userMessage",
                  clientId: "cid-m4-settled",
                  clientUserMessageId: "cid-m4-settled",
                  content: [{ type: "text", text: "回执确认发送正文" }],
                },
              ],
            });
            mock.state.onReceipt = requestId =>
              requestId === "r-send-ok"
                ? {
                    status: 200,
                    body: {
                      id: requestId,
                      requestId,
                      state: "completed",
                      result: {
                        ok: true,
                        threadId: CODEX_PARITY_ID,
                        turnId: "turn-m4-settled",
                        clientUserMessageId: "cid-m4-settled",
                        deliveryState: "accepted",
                      },
                    },
                  }
                : null;
            await cdp.eval(`(async () => {
            const st = await import("/core/state.js");
            const cap = await import("/features/session/capabilities.js");
            const store = await import("/features/conversation/pending-store.js");
            const pendingMod = await import("/features/conversation/pending.js");
            const record = {
              id: "r-send-ok", action: "send",
              payload: { threadId: ${JSON.stringify(CODEX_PARITY_ID)}, prompt: "回执确认发送正文", clientUserMessageId: "cid-m4-settled" },
              deviceId: st.session.device.id, operationScope: cap.privateInputScope(st.session), time: Date.now()
            };
            store.savePending(record);
            await pendingMod.resolvePending(record);
          })()`);
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "").includes("回执确认发送正文")`,
            );
            await new Promise(resolve => setTimeout(resolve, 100));
            const readThreadDelta =
              mock.apiLog.filter(x => x.path === "/api/read/thread" && x.body?.threadId === CODEX_PARITY_ID).length - readThreadBefore;
            const snap = await cdp.eval(`(async () => {
            const rr = await import("/features/conversation/receipt-registry.js");
            const text = document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "";
            const occurrences = text.split("回执确认发送正文").length - 1;
            return { pendingCleared: !rr.receiptById("r-send-ok"), occurrences };
          })()`);
            outcome.send_settled = { ...snap, reloadedThread: readThreadDelta >= 1 };
          }

          // 4) steer_404_confirmed (Claude 引导回执 404 -> 读 queue + history 核对确认，更新队列与 liveStore)
          {
            mock.resetThreads();
            // 手机关联整页按产品规则仅允许 Claude 子代理（canSelectRelatedView 对 side 限制 Codex），与 P0-1 保持一致
            const claudeTid = target.mode === "mobile-side" ? CLAUDE_SUBAGENT_ID : CLAUDE_PARITY_ID;
            const claudeEntry = mock.state.threads.get(claudeTid);
            claudeEntry.capabilities = { ...(claudeEntry.capabilities || {}), queue: true, remoteQueue: true };
            claudeEntry.queueEpoch = "ep-cl-404";
            claudeEntry.queueRevision = 1;
            claudeEntry.queuedMessages = [
              { id: "q-cl-steer", text: "待引导的Claude消息", submission: { status: "queued" } },
              { id: "q-cl-rest", text: "剩余Claude排队", submission: { status: "queued" } },
            ];
            claudeEntry.queuedEdits = [];
            await h.bootPage(target);
            const rootSel = await h.openThreadInTarget(target, claudeTid, "Claude 初始回复");
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "").includes("待引导的Claude消息")`,
            );
            // 模拟服务端已完成引导：队列移除 q-cl-steer，历史已接收 clientId = q-cl-steer
            claudeEntry.queueRevision = 2;
            claudeEntry.queuedMessages = [{ id: "q-cl-rest", text: "剩余Claude排队", submission: { status: "queued" } }];
            claudeEntry.turns.push({
              id: "cl-turn-steered",
              status: "completed",
              items: [
                {
                  id: "cl-u-steered",
                  type: "userMessage",
                  clientId: "q-cl-steer",
                  content: [{ type: "text", text: "待引导的Claude消息" }],
                },
              ],
            });
            mock.state.onReceipt = requestId =>
              requestId === "r-steer-404" ? { status: 404, body: { ok: false, message: "receipt not found" } } : null;
            const steerQueueReadBefore = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === claudeTid).length;
            const steerHistoryReadBefore = mock.apiLog.filter(x => x.path === "/api/read/history" && x.body?.threadId === claudeTid).length;
            await cdp.eval(`(async () => {
            const st = await import("/core/state.js");
            const cap = await import("/features/session/capabilities.js");
            const store = await import("/features/conversation/pending-store.js");
            const pendingMod = await import("/features/conversation/pending.js");
            const record = {
              id: "r-steer-404", action: "steerQueued",
              payload: { threadId: ${JSON.stringify(claudeTid)}, messageId: "q-cl-steer" },
              deviceId: st.session.device.id, operationScope: cap.privateInputScope(st.session), time: Date.now()
            };
            store.savePending(record);
            await pendingMod.resolvePending(record);
          })()`);
            await h.waitFor(`(() => {
            const txt = document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "";
            const msgTxt = document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "";
            return !txt.includes("待引导的Claude消息") && txt.includes("剩余Claude排队") && msgTxt.includes("待引导的Claude消息");
          })()`);
            await new Promise(resolve => setTimeout(resolve, 100));
            const checkedQueue =
              mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === claudeTid).length > steerQueueReadBefore;
            const checkedHistory =
              mock.apiLog.filter(x => x.path === "/api/read/history" && x.body?.threadId === claudeTid).length > steerHistoryReadBefore;
            const snap = await cdp.eval(`(async () => {
            const reg = await import("/core/pane-registry.js");
            const rr = await import("/features/conversation/receipt-registry.js");
            const storeMod = await import("/features/conversation/live-store.js");
            const cap = await import("/features/session/capabilities.js");
            const st = await import("/core/state.js");
            const pane = ${JSON.stringify(target.mode)} === "side"
              ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(claudeTid)})
              : reg.getMainConversationPane();
            const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(claudeTid)});
            const msgTxt = document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "";
            return {
              pendingCleared: !rr.receiptById("r-steer-404"),
              paneQueueIds: (pane?.state?.thread?.queuedMessages || []).map(m => m.id),
              liveQueueIds: (live?.thread?.queuedMessages || []).map(m => m.id),
              queueRev: pane?.state?.queueSnapshotVersion?.queueRevision ?? null,
              hasSteeredMessageInBody: msgTxt.includes("待引导的Claude消息")
            };
          })()`);
            outcome.steer_404_confirmed = { ...snap, checkedQueue, checkedHistory };
          }

          // 5) send_404_confirmed (send 回执 404 -> /api/read/sendState 确认已送达 -> 展示并刷新线程)
          {
            mock.resetThreads();
            const entry = mock.state.threads.get(CODEX_PARITY_ID);
            await h.bootPage(target);
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
            const readThreadBefore = mock.apiLog.filter(x => x.path === "/api/read/thread" && x.body?.threadId === CODEX_PARITY_ID).length;
            entry.turns.push({
              id: "turn-m4-404",
              status: "completed",
              items: [
                {
                  id: "u-m4-404",
                  type: "userMessage",
                  clientId: "cid-m4-404",
                  clientUserMessageId: "cid-m4-404",
                  content: [{ type: "text", text: "404补认送达正文" }],
                },
              ],
            });
            mock.state.onReceipt = requestId =>
              requestId === "r-send-404" ? { status: 404, body: { ok: false, message: "receipt not found" } } : null;
            mock.state.onReadSendState = body =>
              body.threadId === CODEX_PARITY_ID && body.clientUserMessageId === "cid-m4-404"
                ? {
                    status: 200,
                    body: {
                      ok: true,
                      threadId: CODEX_PARITY_ID,
                      clientUserMessageId: "cid-m4-404",
                      confirmed: true,
                      deliveryState: "accepted",
                      turnId: "turn-m4-404",
                    },
                  }
                : null;
            await cdp.eval(`(async () => {
            const st = await import("/core/state.js");
            const cap = await import("/features/session/capabilities.js");
            const store = await import("/features/conversation/pending-store.js");
            const pendingMod = await import("/features/conversation/pending.js");
            const record = {
              id: "r-send-404", action: "send",
              payload: { threadId: ${JSON.stringify(CODEX_PARITY_ID)}, prompt: "404补认送达正文", clientUserMessageId: "cid-m4-404" },
              deviceId: st.session.device.id, operationScope: cap.privateInputScope(st.session), time: Date.now()
            };
            store.savePending(record);
            await pendingMod.resolvePending(record);
          })()`);
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "").includes("404补认送达正文")`,
            );
            await new Promise(resolve => setTimeout(resolve, 100));
            const readThreadDelta =
              mock.apiLog.filter(x => x.path === "/api/read/thread" && x.body?.threadId === CODEX_PARITY_ID).length - readThreadBefore;
            const sendStateCalled = mock.apiLog.some(x => x.path === "/api/read/sendState" && x.body?.clientUserMessageId === "cid-m4-404");
            const snap = await cdp.eval(`(async () => {
            const rr = await import("/features/conversation/receipt-registry.js");
            const text = document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "";
            const occurrences = text.split("404补认送达正文").length - 1;
            return { pendingCleared: !rr.receiptById("r-send-404"), occurrences };
          })()`);
            outcome.send_404_confirmed = { ...snap, sendStateCalled, reloadedThread: readThreadDelta >= 1 };
          }

          assert.equal(cdp.exceptions.length, 0, `[${target.label}][M4-10C] 5 类回执执行不得有异常：${cdp.exceptions.join(" | ")}`);
          return outcome;
        }

        for (const pair of viewportPairs) {
          const mainOutcome = await runFiveReceiptsOnTarget(pair.main);
          const sideOutcome = await runFiveReceiptsOnTarget(pair.side);

          // 先断言每类回执的预期结果，再逐类做主/侧严格等价断言
          assert.deepEqual(
            mainOutcome.queue_completed,
            {
              pendingCleared: true,
              hasResumeControl: true,
              panePaused: true,
              livePaused: true,
              queueRev: 2,
              reloadedQueue: true,
            },
            `[${pair.label}][M4-10C] 主面板 queue_completed 结果不符`,
          );
          assert.deepEqual(
            sideOutcome.queue_completed,
            mainOutcome.queue_completed,
            `[${pair.label}][M4-10C] queue_completed 主侧结果必须完全一致`,
          );

          assert.deepEqual(
            mainOutcome.queue_failed,
            {
              pendingCleared: true,
              areaHidden: true,
              paneCount: 0,
              liveCount: 0,
              queueRev: 2,
              reloadedQueue: true,
            },
            `[${pair.label}][M4-10C] 主面板 queue_failed 结果不符`,
          );
          assert.deepEqual(sideOutcome.queue_failed, mainOutcome.queue_failed, `[${pair.label}][M4-10C] queue_failed 主侧结果必须完全一致`);

          assert.deepEqual(
            mainOutcome.send_settled,
            {
              pendingCleared: true,
              occurrences: 1,
              reloadedThread: true,
            },
            `[${pair.label}][M4-10C] 主面板 send_settled 结果不符`,
          );
          assert.deepEqual(sideOutcome.send_settled, mainOutcome.send_settled, `[${pair.label}][M4-10C] send_settled 主侧结果必须完全一致`);

          assert.deepEqual(
            mainOutcome.steer_404_confirmed,
            {
              pendingCleared: true,
              paneQueueIds: ["q-cl-rest"],
              liveQueueIds: ["q-cl-rest"],
              queueRev: 2,
              hasSteeredMessageInBody: true,
              checkedQueue: true,
              checkedHistory: true,
            },
            `[${pair.label}][M4-10C] 主面板 steer_404_confirmed 结果不符`,
          );
          assert.deepEqual(
            sideOutcome.steer_404_confirmed,
            mainOutcome.steer_404_confirmed,
            `[${pair.label}][M4-10C] steer_404_confirmed 主侧结果必须完全一致`,
          );

          assert.deepEqual(
            mainOutcome.send_404_confirmed,
            {
              pendingCleared: true,
              occurrences: 1,
              sendStateCalled: true,
              reloadedThread: true,
            },
            `[${pair.label}][M4-10C] 主面板 send_404_confirmed 结果不符`,
          );
          assert.deepEqual(
            sideOutcome.send_404_confirmed,
            mainOutcome.send_404_confirmed,
            `[${pair.label}][M4-10C] send_404_confirmed 主侧结果必须完全一致`,
          );
        }
      });

    // =========================================================================
    // [Suite 11] PC 主会话居中方案 B：未开标签页整窗 50vw 居中，开标签页主会话列内对称居中且拖宽自动收窄
    // =========================================================================
    if (shouldRun("LAYOUT-11"))
      await t.test("[Suite-11] PC 主会话未开标签整窗居中、开标签列内对称居中且拖宽右侧标签自动收窄", async () => {
        mock.resetThreads();
        const target1920 = { mode: "main", width: 1920, height: 900, mobile: false, label: "PC-1920-Main" };
        await h.bootPage(target1920);
        await cdp.eval(`localStorage.removeItem("elvesWorkspacePanelWidth")`);
        await h.openThreadInTarget(target1920, PARENT_ID, "父会话初始正文");

        const measureLayout = () =>
          cdp.eval(`(() => {
        const ws = document.querySelector(".workspace");
        const conv = document.querySelector("main.conversation");
        const msgs = document.querySelector("#messages");
        const comp = document.querySelector(".composer-area");
        const anchor = document.querySelector(".composer-anchor");
        const turn = document.querySelector("#messages .turn");
        const reader = document.querySelector(".workspace-reader");
        const r = el => el ? {
          left: Math.round(el.getBoundingClientRect().left),
          right: Math.round(el.getBoundingClientRect().right),
          width: Math.round(el.getBoundingClientRect().width)
        } : null;
        const mcs = getComputedStyle(msgs);
        const acs = getComputedStyle(comp);
        const cr = r(conv), ar = r(anchor), tr = r(turn), rr = r(reader);
        return {
          vw: window.innerWidth,
          readerOpen: ws?.classList.contains("workspace-reader-open") === true,
          conv: cr,
          anchor: ar,
          turn: tr,
          reader: rr,
          msgsPad: { left: parseFloat(mcs.paddingLeft), right: parseFloat(mcs.paddingRight) },
          compPad: { left: parseFloat(acs.paddingLeft), right: parseFloat(acs.paddingRight) },
          msgsOverflowX: msgs.scrollWidth > msgs.clientWidth + 1,
          compOverflowX: comp.scrollWidth > comp.clientWidth + 1,
          anchorMid: ar ? (ar.left + ar.right) / 2 : null,
          turnMid: tr ? (tr.left + tr.right) / 2 : null,
          convMid: cr ? (cr.left + cr.right) / 2 : null,
          turnLeftGap: cr && tr ? tr.left - cr.left : null,
          turnRightGap: cr && tr ? cr.right - tr.right : null
        };
      })()`);

        // 1) 未开标签页（1920px）：保留整窗 50vw 居中逻辑（左 153px / 右 485px，内容宽 950px，中轴对齐 960px）
        const closed1920 = await measureLayout();
        assert.equal(closed1920.readerOpen, false);
        assert.equal(closed1920.anchor.width, 950, "未开标签页应保留 950px 正文宽度上限");
        assert.ok(Math.abs(closed1920.anchorMid - 960) <= 1, `未开标签页应以整窗 50vw(960) 居中，实际=${closed1920.anchorMid}`);
        assert.ok(Math.abs(closed1920.turnMid - 960) <= 1, `未开标签页正文 .turn 中轴应同样对齐 50vw(960)，实际=${closed1920.turnMid}`);
        assert.ok(
          Math.abs(closed1920.msgsPad.left - 153) <= 1 && Math.abs(closed1920.msgsPad.right - 485) <= 1,
          `未开标签页留白不符：${JSON.stringify(closed1920.msgsPad)}`,
        );

        // 2) 点击打开右侧标签页（默认 480px，主会话列 1108px）：在主会话列内左右对称居中（左 79px / 右 79px，不再贴左 24px）
        await cdp.clickSelector(".workspace-reader-toggle");
        await h.waitFor(`document.querySelector(".workspace")?.classList.contains("workspace-reader-open") === true`);
        // 右侧阅读面板与主会话推栏遵循 DESIGN.md 99.1 / OPT-013 播放 220ms 弹入与纯 GPU 子块平移，须等 push-motion-gpu-shift 结算及终态宽度到位后再测量。
        await h.waitFor(`(() => {
        const reader = document.querySelector(".workspace-reader");
        const conv = document.querySelector("main.conversation");
        if (!reader || !conv || conv.classList.contains("push-motion-gpu-shift")) return false;
        const rt = getComputedStyle(reader).transform;
        return (rt === "none" || !rt) && Math.abs(reader.getBoundingClientRect().width - 480) <= 0.1;
      })()`);
        const open480 = await measureLayout();
        assert.equal(open480.readerOpen, true);
        assert.equal(open480.reader.width, 480);
        assert.equal(open480.conv.width, 1108);
        assert.equal(open480.anchor.width, 950, "开标签页且空间充足时应保持 950px 宽度");
        assert.ok(
          Math.abs(open480.turnMid - open480.convMid) <= 1 && Math.abs(open480.turnLeftGap - open480.turnRightGap) <= 1,
          `开标签页后正文 .turn 应在主会话列内左右对称居中（含 scrollbar-gutter: stable both-edges），实际=${JSON.stringify(open480)}`,
        );
        assert.ok(
          Math.abs(open480.msgsPad.left - 79) <= 1 && Math.abs(open480.msgsPad.right - 79) <= 1,
          `开 480px 标签页后主会话应左右各 79px 对称居中，实际=${JSON.stringify(open480.msgsPad)}`,
        );
        assert.ok(Math.abs(open480.compPad.left - open480.compPad.right) <= 1, `输入区应左右对称居中：${JSON.stringify(open480.compPad)}`);
        assert.ok(
          Math.abs(open480.anchorMid - open480.convMid) <= 1,
          `开标签页后主会话中轴(${open480.anchorMid})应对齐主会话列中轴(${open480.convMid})`,
        );

        // 3) 拖动分隔线收窄右侧标签到最小 320px（Home 键）：主会话列 1268px，左右各 159px 对称居中
        await cdp.eval(`(() => {
        const sep = document.querySelector(".workspace-reader-resize");
        sep.focus();
        sep.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
      })()`);
        await new Promise(resolve => setTimeout(resolve, 60));
        const open320 = await measureLayout();
        assert.equal(open320.reader.width, 320);
        assert.equal(open320.conv.width, 1268);
        assert.equal(open320.anchor.width, 950);
        assert.ok(
          Math.abs(open320.msgsPad.left - 159) <= 1 && Math.abs(open320.msgsPad.right - 159) <= 1,
          `右侧标签 320px 时应左右各 159px 对称居中，实际=${JSON.stringify(open320.msgsPad)}`,
        );

        // 4) 拖宽右侧标签至空间不足（按 End 键到最大宽度，给主会话留 360px）：主会话自动兼容收窄并保留左右 24px 边距且无横向溢出
        await cdp.eval(`(() => {
        const sep = document.querySelector(".workspace-reader-resize");
        sep.focus();
        sep.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
      })()`);
        await new Promise(resolve => setTimeout(resolve, 60));
        const openMax = await measureLayout();
        assert.equal(openMax.conv.width, 360, "拖到最宽时主会话列应保留 360px 下限");
        assert.equal(openMax.anchor.width, 312, "主会话列 360px 时正文应自动收窄为 360 - 48 = 312px");
        assert.ok(
          Math.abs(openMax.msgsPad.left - 24) <= 1 && Math.abs(openMax.msgsPad.right - 24) <= 1,
          `拖宽收窄态应保持左右各 24px 最小边距，实际=${JSON.stringify(openMax.msgsPad)}`,
        );
        assert.equal(openMax.msgsOverflowX, false, "收窄后正文区不得横向溢出");
        assert.equal(openMax.compOverflowX, false, "收窄后输入区不得横向溢出");

        // 5) 鼠标拖拽到中间较宽值（例如 900px，主会话列 688px < 998px）：自动收窄为 640px、左右各 24px
        await cdp.eval(`(() => {
        const sep = document.querySelector(".workspace-reader-resize");
        sep.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      })()`);
        await new Promise(resolve => setTimeout(resolve, 60));
        await cdp.eval(`(() => {
        const sep = document.querySelector(".workspace-reader-resize");
        const rect = sep.getBoundingClientRect();
        const startX = rect.left + rect.width / 2;
        sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 1, clientX: startX }));
        sep.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1, clientX: startX - 420 }));
        sep.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1, clientX: startX - 420 }));
      })()`);
        await new Promise(resolve => setTimeout(resolve, 60));
        const open900 = await measureLayout();
        assert.equal(open900.reader.width, 900, "拖拽向左 420px 后右侧标签应为 900px");
        assert.equal(open900.conv.width, 688);
        assert.equal(open900.anchor.width, 640, "主会话列 688px 时应自动收窄为 640px");
        assert.ok(
          Math.abs(open900.msgsPad.left - 24) <= 1 && Math.abs(open900.msgsPad.right - 24) <= 1,
          `900px 标签收窄态应保留左右各 24px 边距，实际=${JSON.stringify(open900.msgsPad)}`,
        );
        assert.equal(open900.msgsOverflowX, false);

        // 6) 超宽屏 2560px 打开 480px 标签页（主会话列 1748px）：列内左右各 399px 居中
        await cdp.eval(`document.querySelector(".workspace-reader-resize").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: 2560, height: 900, deviceScaleFactor: 1, mobile: false });
        await new Promise(resolve => setTimeout(resolve, 80));
        const open2560 = await measureLayout();
        assert.equal(open2560.conv.width, 1748);
        assert.equal(open2560.anchor.width, 950);
        assert.ok(
          Math.abs(open2560.msgsPad.left - 399) <= 1 && Math.abs(open2560.msgsPad.right - 399) <= 1,
          `2560px 开 480px 标签页应左右各 399px 居中，实际=${JSON.stringify(open2560.msgsPad)}`,
        );

        // 7) 切回 1920px 并收起标签页：恢复未开标签页的整窗 50vw 居中逻辑，清理测试持久化宽度
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 900, deviceScaleFactor: 1, mobile: false });
        await new Promise(resolve => setTimeout(resolve, 80));
        await cdp.clickSelector(".workspace-reader-toggle");
        await h.waitFor(`document.querySelector(".workspace")?.classList.contains("workspace-reader-open") === false`);
        // 等待右侧标签 165ms 退场与主会话 push-motion-gpu-shift 纯 GPU 子块平移完全结算后再测量终态位置。
        await h.waitFor(`(() => {
        const conv = document.querySelector("main.conversation");
        const ws = document.querySelector(".workspace");
        if (!conv || !ws) return false;
        return !conv.classList.contains("push-motion-gpu-shift")
          && !ws.classList.contains("workspace-reader-closing");
      })()`);
        const restored1920 = await measureLayout();
        assert.equal(restored1920.readerOpen, false);
        assert.ok(Math.abs(restored1920.anchorMid - 960) <= 1, `收起标签页后应恢复整窗 50vw(960) 居中，实际=${restored1920.anchorMid}`);
        assert.ok(
          Math.abs(restored1920.msgsPad.left - 153) <= 1 && Math.abs(restored1920.msgsPad.right - 485) <= 1,
          `收起标签页后留白应恢复为 153/485，实际=${JSON.stringify(restored1920.msgsPad)}`,
        );
        await cdp.eval(`localStorage.removeItem("elvesWorkspacePanelWidth")`);
        assert.equal(cdp.exceptions.length, 0, `[Suite-11] 不得有未捕获运行时异常：${cdp.exceptions.join(" | ")}`);
      });

    if (shouldRun("Suite-12"))
      await t.test("Suite-12: AGY 会话正文子智能体卡片点击进入子智能体页面（PC 右侧标签 + 手机整页 + 侧边/子智能体防嵌套）", async () => {
        const AGY_PARENT_ID = "antigravity-64e5eafd-8976-43c6-99b8-a91a9642b832";
        const AGY_SUBAGENT_ID = "antigravity-agent-64e5eafd-8976-43c6-99b8-a91a9642b832__17146761-fde2-453f-8ad3-88890abe718d";
        const AGY_ACTIVE_SUBAGENT_ID = "antigravity-agent-64e5eafd-8976-43c6-99b8-a91a9642b832__33333333-4444-5555-6666-777777777777";
        const AGY_GRANDCHILD_ID = "antigravity-agent-64e5eafd-8976-43c6-99b8-a91a9642b832__22222222-3333-4444-5555-666666666666";

        mock.resetThreads();
        try {
          mock.state.antigravitySessions = true;
          mock.state.threads.set(AGY_PARENT_ID, {
            id: AGY_PARENT_ID,
            title: "AGY 主会话（含子智能体卡片）",
            backend: "antigravity",
            instanceId: "antigravity:local",
            cwd: "/workspace/parity",
            model: "gemini-4-neon",
            reasoningEffort: "high",
            status: { type: "idle" },
            hasUnreadTurn: false,
            readOnly: false,
            ephemeral: false,
            capabilities: { subagents: true, sideThreads: false, goalComposer: false, compact: false, queue: true },
            turns: [
              {
                id: "agy-turn-1",
                status: "completed",
                items: [
                  { id: "agy-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "派发子智能体做排查" }] },
                  {
                    id: "agy-subcard-1",
                    type: "collabAgentToolCall",
                    source: "antigravity",
                    tool: "spawn_agent",
                    displayName: "AGY 排查子智能体",
                    displayStatus: "completed",
                    status: "completed",
                    agentThreadId: AGY_SUBAGENT_ID,
                  },
                  { id: "agy-a1", type: "agentMessage", status: "completed", text: "AGY 主会话总结完成" },
                ],
              },
              {
                id: "agy-turn-2",
                status: "inProgress",
                items: [
                  { id: "agy-u2", type: "userMessage", status: "completed", content: [{ type: "text", text: "继续派发实时巡检子智能体" }] },
                  {
                    id: "agy-subcard-active",
                    type: "collabAgentToolCall",
                    source: "antigravity",
                    tool: "spawn_agent",
                    displayName: "AGY 实时巡检子智能体",
                    displayStatus: "active",
                    status: "inProgress",
                    agentThreadId: AGY_ACTIVE_SUBAGENT_ID,
                  },
                ],
              },
            ],
          });
          mock.state.threads.set(AGY_SUBAGENT_ID, {
            id: AGY_SUBAGENT_ID,
            title: "AGY 排查子智能体",
            agentName: "AGY 排查子智能体",
            viewKind: "subagent",
            parentThreadId: AGY_PARENT_ID,
            backend: "antigravity",
            instanceId: "antigravity:local",
            cwd: "/workspace/parity",
            model: "gemini-4-neon",
            reasoningEffort: "high",
            status: { type: "idle" },
            hasUnreadTurn: false,
            readOnly: true,
            ephemeral: false,
            capabilities: { subagents: true, sideThreads: false },
            turns: [
              {
                id: "agy-sub-turn-1",
                status: "completed",
                items: [
                  { id: "agy-sub-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "子智能体任务指令" }] },
                  {
                    id: "agy-nested-card-1",
                    type: "collabAgentToolCall",
                    source: "antigravity",
                    tool: "spawn_agent",
                    displayName: "孙级嵌套子智能体",
                    displayStatus: "completed",
                    status: "completed",
                    agentThreadId: AGY_GRANDCHILD_ID,
                  },
                  { id: "agy-sub-a1", type: "agentMessage", status: "completed", text: "AGY 子智能体真实排查正文" },
                ],
              },
            ],
          });
          mock.state.threads.set(AGY_ACTIVE_SUBAGENT_ID, {
            id: AGY_ACTIVE_SUBAGENT_ID,
            title: "AGY 实时巡检子智能体",
            agentName: "AGY 实时巡检子智能体",
            viewKind: "subagent",
            parentThreadId: AGY_PARENT_ID,
            backend: "antigravity",
            instanceId: "antigravity:local",
            cwd: "/workspace/parity",
            model: "gemini-4-neon",
            reasoningEffort: "high",
            status: { type: "active" },
            hasUnreadTurn: false,
            readOnly: true,
            ephemeral: false,
            capabilities: { subagents: true, sideThreads: false },
            turns: [
              {
                id: "agy-active-sub-turn-1",
                status: "inProgress",
                items: [
                  { id: "agy-active-sub-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "实时巡检任务" }] },
                  { id: "agy-active-sub-a1", type: "agentMessage", status: "inProgress", text: "AGY 活跃子智能体实时正文" },
                ],
              },
            ],
          });
          // 同时在 Codex 侧边线程内放一张有效子智能体卡片，验证同文档 side 面板同样禁止嵌套打开
          const sideThread = mock.state.threads.get(CODEX_PARITY_ID);
          sideThread.turns[0].items.splice(1, 0, {
            id: "side-nested-subcard",
            type: "collabAgentToolCall",
            tool: "spawn_agent",
            displayName: "侧边内嵌子智能体",
            displayStatus: "completed",
            status: "completed",
            agentThreadId: CLAUDE_SUBAGENT_ID,
          });

          // 1) PC 宽屏：未折叠活跃卡片经真实键盘 Space 首次打开右侧标签，再点击已完成卡片打开第二标签，验证防嵌套与切回不置灰
          await h.bootPage(MATRIX_TARGETS[0]);
          await h.openThreadInTarget(MATRIX_TARGETS[0], AGY_PARENT_ID, "AGY 主会话总结完成");
          const activeCardSel = 'main.conversation [data-key="agy-turn-2:agy-subcard-active"][role="button"]';
          await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(activeCardSel)}))`);

          // 首次未展开右侧面板时，通过真实 CDP 键盘 Space 直接激活未折叠活跃子智能体卡片
          await cdp.eval(`document.querySelector(${JSON.stringify(activeCardSel)})?.focus()`);
          await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", text: " " });
          await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space" });
          const activeSubPaneSel = `.workspace-reader [data-pane-mode="subagent"][data-thread-id=${JSON.stringify(AGY_ACTIVE_SUBAGENT_ID)}]`;
          await h.waitFor(`(() => {
          const pane = document.querySelector(${JSON.stringify(activeSubPaneSel)});
          return Boolean(pane && (pane.querySelector('.messages')?.textContent || '').includes('AGY 活跃子智能体实时正文'));
        })()`);

          // 展开首轮折叠活动，验证已完成卡片属性并真实鼠标点击打开第二个只读子智能体标签
          await cdp.eval(`(() => {
          const group = document.querySelector('main.conversation .turn[data-turn-id="agy-turn-1"] .activity-group');
          if (group && !group.open) group.querySelector('summary')?.click();
        })()`);
          const completedCardSel = 'main.conversation [data-key="agy-turn-1:agy-subcard-1"][role="button"]';
          await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(completedCardSel)}))`);

          const pcCardMeta = await cdp.eval(`(() => {
          const card = document.querySelector(${JSON.stringify(completedCardSel)});
          if (!card) return null;
          return {
            role: card.getAttribute('role'),
            tabIndex: card.tabIndex,
            ariaLabel: card.getAttribute('aria-label'),
            cursor: getComputedStyle(card).cursor
          };
        })()`);
          assert.equal(pcCardMeta?.role, "button", "PC 主会话正文 AGY 子智能体卡片必须具有 role=button");
          assert.equal(pcCardMeta?.tabIndex, 0);
          assert.equal(pcCardMeta?.cursor, "pointer");
          assert.match(pcCardMeta?.ariaLabel || "", /查看会话/);

          const clickRes = await cdp.clickSelector(completedCardSel);
          assert.equal(clickRes.hitSelf, true, "点击 AGY 主会话正文子智能体卡片必须直接命中卡片");

          const subPaneSel = `.workspace-reader [data-pane-mode="subagent"][data-thread-id=${JSON.stringify(AGY_SUBAGENT_ID)}]`;
          await h.waitFor(`(() => {
          const pane = document.querySelector(${JSON.stringify(subPaneSel)});
          return Boolean(pane && (pane.querySelector('.messages')?.textContent || '').includes('AGY 子智能体真实排查正文'));
        })()`);

          // 验证右侧只读标签页形态与主会话未切换
          const pcOpenState = await cdp.eval(`(() => {
          const main = document.querySelector('main.conversation');
          const pane = document.querySelector(${JSON.stringify(subPaneSel)});
          const group = pane?.querySelector('.activity-group');
          if (group && !group.open) group.querySelector('summary')?.click();
          return {
            mainThreadId: main?.dataset.threadId,
            readerOpen: document.querySelector('.workspace')?.classList.contains('workspace-reader-open'),
            hasMetaBar: Boolean(pane?.querySelector('.conversation-pane-meta')),
            hasForm: Boolean(pane?.querySelector('form')),
            tabCount: document.querySelectorAll('.workspace-reader-tab').length
          };
        })()`);
          assert.equal(pcOpenState.mainThreadId, AGY_PARENT_ID, "打开右侧子智能体标签不得切换主会话");
          assert.equal(pcOpenState.readerOpen, true);
          assert.equal(pcOpenState.hasMetaBar, true);
          assert.equal(pcOpenState.hasForm, false, "只读子智能体标签页不得渲染输入框");
          assert.equal(pcOpenState.tabCount, 2);

          // 展开子智能体面板中的折叠活动，验证内部孙级子智能体卡片不可点击（防嵌套）
          await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(`${subPaneSel} .subagent-item`)}))`);
          const nestedSubCard = await cdp.eval(`(() => {
          const card = document.querySelector(${JSON.stringify(`${subPaneSel} .subagent-item`)});
          if (!card) return null;
          card.click();
          return {
            role: card.getAttribute('role'),
            tabindex: card.getAttribute('tabindex'),
            hasOnClick: typeof card.onclick === 'function',
            disabledClass: card.classList.contains('subagent-item-disabled'),
            ariaDisabled: card.getAttribute('aria-disabled'),
            tabCountAfterClick: document.querySelectorAll('.workspace-reader-tab').length
          };
        })()`);
          assert.equal(nestedSubCard?.role, null, "只读子智能体标签页内嵌套卡片不得为 button");
          assert.equal(nestedSubCard?.tabindex, null);
          assert.equal(nestedSubCard?.hasOnClick, false);
          assert.equal(nestedSubCard?.disabledClass, false);
          assert.equal(nestedSubCard?.ariaDisabled, null);
          assert.equal(nestedSubCard?.tabCountAfterClick, 2, "点击只读子智能体面板内卡片不得嵌套打开新标签");

          // 主会话正文卡片经真实 CDP 键盘 Enter 激活并复用既有右侧标签（不重复开第三个标签）
          await cdp.eval(`document.querySelector(${JSON.stringify(completedCardSel)})?.focus()`);
          await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
          await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
          await new Promise(resolve => setTimeout(resolve, 80));
          const tabCountAfterKey = await cdp.eval(`document.querySelectorAll('.workspace-reader-tab').length`);
          assert.equal(tabCountAfterKey, 2, "真实键盘 Enter 再次打开同一子智能体应复用既有标签");

          // 切到 Codex 主会话并打开侧边会话标签页（mode="side"），验证侧边正文内子智能体卡片真点禁止嵌套打开
          const sideRootSel = await h.openThreadInTarget(MATRIX_TARGETS[1], CODEX_PARITY_ID, "保留基底消息");
          await cdp.eval(`(() => {
          const group = document.querySelector(${JSON.stringify(`${sideRootSel} .activity-group`)});
          if (group && !group.open) group.querySelector('summary')?.click();
        })()`);
          await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(`${sideRootSel} .subagent-item`)}))`);
          const sideNestedCard = await cdp.eval(`(() => {
          const card = document.querySelector(${JSON.stringify(`${sideRootSel} .subagent-item`)});
          if (!card) return null;
          const beforeTabs = document.querySelectorAll('.workspace-reader-tab').length;
          card.click();
          return {
            role: card.getAttribute('role'),
            tabindex: card.getAttribute('tabindex'),
            hasOnClick: typeof card.onclick === 'function',
            disabledClass: card.classList.contains('subagent-item-disabled'),
            beforeTabs,
            afterTabs: document.querySelectorAll('.workspace-reader-tab').length
          };
        })()`);
          assert.equal(sideNestedCard?.role, null, "同文档侧边会话面板内的子智能体卡片不得嵌套打开");
          assert.equal(sideNestedCard?.tabindex, null);
          assert.equal(sideNestedCard?.hasOnClick, false);
          assert.equal(sideNestedCard?.disabledClass, false);
          assert.equal(sideNestedCard?.afterTabs, sideNestedCard?.beforeTabs, "点击侧边面板内子智能体卡片不得新增标签");

          // 切回 AGY 主会话，验证恢复的右侧子智能体标签页卡片不会被 rebind 暂态空 thread 误置灰残留
          await h.openThreadInTarget(MATRIX_TARGETS[0], AGY_PARENT_ID, "AGY 主会话总结完成");
          await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(`${subPaneSel} .subagent-item`)}))`);
          const restoredSubCard = await cdp.eval(`(() => {
          const card = document.querySelector(${JSON.stringify(`${subPaneSel} .subagent-item`)});
          return card ? {
            disabledClass: card.classList.contains('subagent-item-disabled'),
            ariaDisabled: card.getAttribute('aria-disabled'),
            role: card.getAttribute('role')
          } : null;
        })()`);
          assert.equal(restoredSubCard?.disabledClass, false, "切回已有只读子智能体标签的 AGY 主会话时，右侧卡片不得被误置灰");
          assert.equal(restoredSubCard?.ariaDisabled, null);
          assert.equal(restoredSubCard?.role, null);

          // 2) 手机窄屏：点击 AGY 主会话正文子智能体卡片 -> 整页进入只读子智能体，内部卡片防嵌套，返回后真实二次点击仍可进入
          await h.bootPage(MATRIX_TARGETS[2]);
          await h.openThreadInTarget(MATRIX_TARGETS[2], AGY_PARENT_ID, "AGY 主会话总结完成");
          await cdp.eval(`(() => {
          const group = document.querySelector('main.conversation .turn[data-turn-id="agy-turn-1"] .activity-group');
          if (group && !group.open) group.querySelector('summary')?.click();
        })()`);
          await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(completedCardSel)}))`);

          const mobileClick = await cdp.clickSelector(completedCardSel);
          assert.equal(mobileClick.hitSelf, true);

          const waitMobileSubagentPage = () =>
            h.waitFor(`(() => {
          const main = document.querySelector('main.conversation');
          const back = document.getElementById('related-session-back');
          const dockOpen = !!document.querySelector('.workspace-reader:not([hidden])');
          return main?.dataset.threadId === ${JSON.stringify(AGY_SUBAGENT_ID)}
            && back?.hidden === false
            && !dockOpen
            && (main.querySelector('.messages')?.textContent || '').includes('AGY 子智能体真实排查正文');
        })()`);
          await waitMobileSubagentPage();

          await cdp.eval(`(() => {
          const group = document.querySelector('main.conversation .activity-group');
          if (group && !group.open) group.querySelector('summary')?.click();
        })()`);
          await h.waitFor(`Boolean(document.querySelector('main.conversation .subagent-item'))`);
          const mobileNestedCard = await cdp.eval(`(() => {
          const card = document.querySelector('main.conversation .subagent-item');
          const composerHidden = document.querySelector('main.conversation form')?.hidden === true;
          return card ? {
            role: card.getAttribute('role'),
            tabindex: card.getAttribute('tabindex'),
            hasOnClick: typeof card.onclick === 'function',
            composerHidden
          } : null;
        })()`);
          assert.equal(mobileNestedCard?.composerHidden, true, "手机只读子智能体整页必须隐藏输入区");
          assert.equal(mobileNestedCard?.role, null, "手机只读子智能体整页内的嵌套卡片不得可点击");
          assert.equal(mobileNestedCard?.tabindex, null);
          assert.equal(mobileNestedCard?.hasOnClick, false);

          // 点击返回回到 AGY 主会话，确认卡片恢复后真正执行第二次点击并再次进入 AGY 子智能体整页
          await h.waitFor(
            `document.getElementById('related-session-back')?.hidden === false && getComputedStyle(document.querySelector('main.conversation')).transform === 'none'`,
          );
          await cdp.clickSelector("#related-session-back");
          await h.waitFor(`(() => {
          const main = document.querySelector('main.conversation');
          const back = document.getElementById('related-session-back');
          return main?.dataset.threadId === ${JSON.stringify(AGY_PARENT_ID)}
            && back?.hidden === true
            && !document.querySelector('.workspace')?.inert;
        })()`);
          await cdp.eval(`(() => {
          const group = document.querySelector('main.conversation .turn[data-turn-id="agy-turn-1"] .activity-group');
          if (group && !group.open) group.querySelector('summary')?.click();
        })()`);
          await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(completedCardSel)}))`);
          const secondMobileClick = await cdp.clickSelector(completedCardSel);
          assert.equal(secondMobileClick.hitSelf, true, "返回主会话后二次点击子智能体卡片必须命中");
          await waitMobileSubagentPage();

          assert.equal(cdp.exceptions.length, 0, `[Suite-12] 不得有未捕获运行时异常：${cdp.exceptions.join(" | ")}`);
        } finally {
          mock.resetThreads();
        }
      });

    if (shouldRun("Suite-13"))
      await t.test("Suite-13: UI-007/UI-008 手机与 PC 子智能体菜单稳定性、多入口层级返回与全屏覆盖冻结", async () => {
        const AGY_PARENT_ID = "antigravity-77e5eafd-8976-43c6-99b8-a91a9642b832";
        const AGY_DONE_SUB_ID = "antigravity-agent-77e5eafd-8976-43c6-99b8-a91a9642b832__17146761-fde2-453f-8ad3-88890abe718d";
        const AGY_ACTIVE_SUB_ID = "antigravity-agent-77e5eafd-8976-43c6-99b8-a91a9642b832__33333333-4444-5555-6666-777777777777";
        const CODEX_ACTIVE_SUB_ID = "codex-subagent-active-13";
        const CODEX_DONE_SUB_ID = "codex-subagent-done-13";

        mock.resetThreads();
        try {
          mock.state.antigravitySessions = true;
          mock.state.threads.set(AGY_PARENT_ID, {
            id: AGY_PARENT_ID,
            title: "AGY 导航验收主会话",
            backend: "antigravity",
            instanceId: "antigravity:local",
            cwd: "/workspace/parity",
            model: "gemini-4-neon",
            reasoningEffort: "high",
            status: { type: "idle" },
            hasUnreadTurn: false,
            readOnly: false,
            ephemeral: false,
            capabilities: { subagents: true, sideThreads: false, goalComposer: false, compact: false, queue: true },
            turns: [
              {
                id: "agy13-t1",
                status: "completed",
                items: [
                  { id: "agy13-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "测试子智能体导航" }] },
                  {
                    id: "agy13-card-done",
                    type: "collabAgentToolCall",
                    source: "antigravity",
                    tool: "spawn_agent",
                    displayName: "已完成 AGY 子代理",
                    displayStatus: "completed",
                    status: "completed",
                    agentThreadId: AGY_DONE_SUB_ID,
                  },
                  { id: "agy13-a1", type: "agentMessage", status: "completed", text: "AGY 导航验收正文" },
                ],
              },
            ],
          });
          mock.state.threads.set(AGY_DONE_SUB_ID, {
            id: AGY_DONE_SUB_ID,
            title: "已完成 AGY 子代理",
            agentName: "已完成 AGY 子代理",
            viewKind: "subagent",
            parentThreadId: AGY_PARENT_ID,
            backend: "antigravity",
            instanceId: "antigravity:local",
            cwd: "/workspace/parity",
            model: "gemini-4-neon",
            reasoningEffort: "high",
            status: { type: "idle" },
            hasUnreadTurn: false,
            readOnly: true,
            ephemeral: false,
            capabilities: { subagents: true, sideThreads: false },
            turns: [
              {
                id: "agy13-st1",
                status: "completed",
                items: [{ id: "agy13-sa1", type: "agentMessage", status: "completed", text: "已完成 AGY 子代理详情正文" }],
              },
            ],
          });
          mock.state.threads.set(AGY_ACTIVE_SUB_ID, {
            id: AGY_ACTIVE_SUB_ID,
            title: "运行中 AGY 子代理",
            agentName: "运行中 AGY 子代理",
            viewKind: "subagent",
            parentThreadId: AGY_PARENT_ID,
            backend: "antigravity",
            instanceId: "antigravity:local",
            cwd: "/workspace/parity",
            model: "gemini-4-neon",
            reasoningEffort: "high",
            status: { type: "active" },
            hasUnreadTurn: false,
            readOnly: true,
            ephemeral: false,
            capabilities: { subagents: true, sideThreads: false },
            turns: [
              {
                id: "agy13-st2",
                status: "inProgress",
                items: [{ id: "agy13-sa2", type: "agentMessage", status: "inProgress", text: "运行中 AGY 子代理详情正文" }],
              },
            ],
          });
          mock.state.threads.set(CODEX_ACTIVE_SUB_ID, {
            id: CODEX_ACTIVE_SUB_ID,
            title: "运行中 Codex 子代理",
            agentName: "运行中 Codex 子代理",
            viewKind: "subagent",
            parentThreadId: PARENT_ID,
            backend: "codex",
            instanceId: "codex:local",
            cwd: "/workspace/parity",
            model: "gpt-5.4",
            reasoningEffort: "medium",
            status: { type: "active" },
            hasUnreadTurn: false,
            readOnly: true,
            ephemeral: false,
            capabilities: { subagents: true, sideThreads: false },
            turns: [
              {
                id: "cdx13-st1",
                status: "inProgress",
                items: [{ id: "cdx13-sa1", type: "agentMessage", status: "inProgress", text: "运行中 Codex 子代理详情正文" }],
              },
            ],
          });
          mock.state.threads.set(CODEX_DONE_SUB_ID, {
            id: CODEX_DONE_SUB_ID,
            title: "已完成 Codex 子代理",
            agentName: "已完成 Codex 子代理",
            viewKind: "subagent",
            parentThreadId: PARENT_ID,
            backend: "codex",
            instanceId: "codex:local",
            cwd: "/workspace/parity",
            model: "gpt-5.4",
            reasoningEffort: "medium",
            status: { type: "idle" },
            hasUnreadTurn: false,
            readOnly: true,
            ephemeral: false,
            capabilities: { subagents: true, sideThreads: false },
            turns: [
              {
                id: "cdx13-st2",
                status: "completed",
                items: [
                  { id: "cdx13-sa2", type: "agentMessage", status: "completed", text: "已完成 Codex 子代理详情正文，查看 `src/demo.js`" },
                ],
              },
            ],
          });

          const installMenuWatch = async () =>
            cdp.eval(`(() => {
          const menu = document.querySelector('.session-related-menu');
          window.__menuDrops = [];
          const record = (phase) => {
            if (!menu) return;
            const keys = [...menu.querySelectorAll('[data-menu-key^="subagent:"], [data-menu-key="open-subagents-list"]')].map(n => n.dataset.menuKey);
            const subGroup = menu.querySelector('section[aria-label="子智能体"]');
            const disabled = !!subGroup?.classList.contains('session-related-menu-disabled');
            if (!keys.length || disabled) {
              window.__menuDrops.push({ phase, keys, disabled, hash: location.hash, covered: !!document.querySelector('.session-related-menu-layer')?.inert });
            }
          };
          window.__menuWatchObserver?.disconnect();
          window.__menuWatchObserver = new MutationObserver(() => record('mutation'));
          if (menu) window.__menuWatchObserver.observe(menu, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
          record('init');
        })()`);

          // 1) 手机窄屏（AGY + 慢 read/thread 260ms）：会话菜单 -> "1 完成" 列表整页 -> 子智能体详情 -> 返回列表 -> 返回主会话
          await h.bootPage(MATRIX_TARGETS[2]);
          await h.openThreadInTarget(MATRIX_TARGETS[2], AGY_PARENT_ID, "AGY 导航验收正文");
          await cdp.clickSelector("#open-session-tools");
          await h.waitFor(
            `Boolean(document.querySelector('.session-related-menu [data-menu-key="open-subagents-list"]') && document.querySelector('.session-related-menu [data-menu-key="subagent:${AGY_ACTIVE_SUB_ID}"]'))`,
          );
          await installMenuWatch();

          const beforeRelatedCount = mock.apiLog.filter(e => e.path === "/api/read/relatedThreads").length;
          mock.state.onReadThread = async () => {
            await new Promise(resolve => setTimeout(resolve, 260));
            return null;
          };

          // 点击“1 完成”打开子智能体列表整页（等待 220ms 滑入动画到位后再点击行）
          await cdp.clickSelector('.session-related-menu [data-menu-key="open-subagents-list"]');
          await h.waitFor(`(() => {
          const panel = document.querySelector('.subagents-mobile:not([hidden]).session-tools-visible');
          const row = panel?.querySelector('.subagent-list-row[data-subagent-id="${AGY_DONE_SUB_ID}"]');
          return Boolean(panel && row && Math.abs(panel.getBoundingClientRect().left) < 1);
        })()`);

          // 从列表整页点击已完成子智能体进入详情：校验入场过渡期间列表保持在 z-index:200 垫底（hidden=false + inert=true），
          // 避免先隐藏列表露出下层主会话背景与常驻会话菜单，待 170ms 动画结束后自动隐藏。
          await cdp.eval(`(() => {
          const panel = document.querySelector('.subagents-mobile');
          window.__subagentEntrySamples = [];
          const sample = (phase) => {
            const conv = document.querySelector('main.conversation');
            const rect = panel?.getBoundingClientRect?.();
            window.__subagentEntrySamples.push({
              phase,
              panelHidden: panel?.hidden ?? null,
              panelInert: panel?.inert ?? null,
              panelSuspendedClass: Boolean(panel?.classList?.contains('subagents-mobile-suspended')),
              panelLeft: rect ? Math.round(rect.left) : null,
              convThreadId: conv?.dataset?.threadId || '',
              relatedView: Boolean(document.querySelector('.workspace.related-session-view')),
            });
          };
          panel?.addEventListener('click', () => {
            queueMicrotask(() => sample('microtask'));
            requestAnimationFrame(() => sample('raf-1'));
          }, { once: true });
        })()`);
          await cdp.clickSelector(`.subagents-mobile .subagent-list-row[data-subagent-id="${AGY_DONE_SUB_ID}"]`);
          await h.waitFor(
            `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_DONE_SUB_ID)} && document.getElementById('related-session-back')?.hidden === false && (document.querySelector('#messages')?.textContent || '').includes('已完成 AGY 子代理详情正文') && document.querySelector('.subagents-mobile')?.hidden === true`,
          );
          const entrySamples = await cdp.eval(`window.__subagentEntrySamples`);
          const microSample = entrySamples.find(item => item.phase === "microtask");
          assert.ok(microSample, "应采到点击子代理列表项后的同步过渡采样");
          assert.equal(microSample.relatedView, true, "点击后应立即进入关联子代理详情视图");
          assert.equal(
            microSample.panelHidden,
            false,
            `进入详情过渡期子代理列表不得提前隐藏露出主会话，实际=${JSON.stringify(entrySamples)}`,
          );
          assert.equal(microSample.panelInert, true, "进入详情过渡期垫底列表须立即置 inert 禁交互");
          assert.equal(microSample.panelSuspendedClass, true, "进入详情过渡期垫底列表须挂载 subagents-mobile-suspended 类");
          assert.equal(microSample.panelLeft, 0, "进入详情过渡期垫底列表须留在视口 left=0 处覆盖下层");

          const detailBackAria = await cdp.eval(`document.getElementById('related-session-back')?.getAttribute('aria-label')`);
          assert.equal(detailBackAria, "返回子智能体列表", "从子智能体列表整页进入详情时，返回按钮无障碍名称应为返回子智能体列表");

          // 点击返回：必须准确回到 .subagents-mobile 子智能体列表整页，绝不跳回主会话！
          await cdp.clickSelector("#related-session-back");
          await h.waitFor(
            `!document.querySelector('.related-session-exit-layer') && document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_PARENT_ID)}`,
            8000,
          );
          const afterBackToList = await cdp.eval(`({
          listVisible: !!document.querySelector('.subagents-mobile:not([hidden]).session-tools-visible'),
          rowPresent: !!document.querySelector('.subagents-mobile .subagent-list-row[data-subagent-id="${AGY_DONE_SUB_ID}"]'),
          hasListRoute: Boolean(history.state?.elvesSubagentsView),
          menuCovered: !!document.querySelector('.session-related-menu-layer')?.inert,
          mainThreadId: document.querySelector('main.conversation')?.dataset.threadId
        })`);
          assert.equal(
            afterBackToList.listVisible,
            true,
            `UI-008：从列表整页进子智能体详情后返回必须回到列表整页，实际=${JSON.stringify(afterBackToList)}`,
          );
          assert.equal(afterBackToList.rowPresent, true);
          assert.equal(afterBackToList.hasListRoute, true);
          assert.equal(afterBackToList.menuCovered, true, "停留在列表整页时下层主会话菜单应保持覆盖冻结");
          assert.equal(afterBackToList.mainThreadId, AGY_PARENT_ID);

          // 验证浏览器前进（H1 -> H2）再经 Android 原生返回键回到列表（H2 -> H1），再经原生返回键回到主会话（H1 -> H0）
          await cdp.eval(`history.forward()`);
          await h.waitFor(
            `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_DONE_SUB_ID)} && document.getElementById('related-session-back')?.hidden === false`,
          );
          assert.equal(
            await cdp.eval(`document.getElementById('related-session-back')?.getAttribute('aria-label')`),
            "返回子智能体列表",
            "浏览器前进回子智能体详情后应保持可返回子智能体列表",
          );
          await cdp.eval(`window.dispatchEvent(new CustomEvent('elves-native-back', { cancelable: true }))`);
          await h.waitFor(
            `Boolean(document.querySelector('.subagents-mobile:not([hidden]).session-tools-visible') && !document.querySelector('.related-session-exit-layer'))`,
            8000,
          );
          assert.equal(
            await cdp.eval(`document.querySelector('.session-related-menu-layer')?.inert === true`),
            true,
            "原生返回键退回列表整页时下层会话菜单应继续冻结",
          );

          // 再经原生返回键退出列表整页：退回主会话并露出保持展开且从未清空的会话菜单
          await cdp.eval(`window.dispatchEvent(new CustomEvent('elves-native-back', { cancelable: true }))`);
          await h.waitFor(
            `!document.querySelector('.subagents-mobile') && document.querySelector('.session-related-menu-layer')?.inert === false`,
          );
          await new Promise(resolve => setTimeout(resolve, 350));

          const listFlowDrops = await cdp.eval(`window.__menuDrops`);
          assert.deepEqual(
            listFlowDrops,
            [],
            `UI-007：经列表页进入子智能体并返回全过程，会话菜单子智能体列表不得消失或置灰，实际=${JSON.stringify(listFlowDrops)}`,
          );
          const badRelatedCalls = mock.apiLog
            .slice(beforeRelatedCount)
            .filter(e => e.path === "/api/read/relatedThreads" && e.body?.threadId !== AGY_PARENT_ID);
          assert.deepEqual(
            badRelatedCalls,
            [],
            `进入/返回子智能体期间不得以子智能体 ID 发起 relatedThreads 请求，实际=${JSON.stringify(badRelatedCalls)}`,
          );

          // 2) 手机窄屏入口 2（会话菜单运行中条目直接进详情）：进入与返回过程菜单不清空、返回直接落回主会话（不误开列表页）
          await installMenuWatch();
          await cdp.clickSelector(`.session-related-menu [data-menu-key="subagent:${AGY_ACTIVE_SUB_ID}"]`);
          await h.waitFor(
            `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_ACTIVE_SUB_ID)} && document.getElementById('related-session-back')?.hidden === false && getComputedStyle(document.querySelector('main.conversation')).transform === 'none'`,
          );
          const directBackAria = await cdp.eval(`document.getElementById('related-session-back')?.getAttribute('aria-label')`);
          assert.equal(directBackAria, "返回主会话");
          await cdp.clickSelector("#related-session-back");
          await h.waitFor(
            `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_PARENT_ID)} && !document.querySelector('.related-session-exit-layer') && document.querySelector('.session-related-menu-layer')?.inert === false`,
          );
          await new Promise(resolve => setTimeout(resolve, 350));
          const directFlowDrops = await cdp.eval(`window.__menuDrops`);
          assert.deepEqual(
            directFlowDrops,
            [],
            `UI-007：从会话菜单直接点击运行中子智能体进出详情，菜单子智能体列表不得消失或置灰，实际=${JSON.stringify(directFlowDrops)}`,
          );
          assert.equal(
            await cdp.eval(`Boolean(document.querySelector('.subagents-mobile'))`),
            false,
            "从菜单直接进详情返回后不得误弹出子智能体列表页",
          );

          // 3) 手机窄屏入口 3（正文子智能体卡片）与入口切换往返：关闭菜单后点正文卡片 -> 返回主会话（菜单保持关闭且不误弹列表页）
          await cdp.clickSelector("#open-session-tools");
          await h.waitFor(`document.querySelector('.session-related-menu-layer')?.hidden === true`);
          await cdp.eval(`(() => {
          const group = document.querySelector('main.conversation .turn[data-turn-id="agy13-t1"] .activity-group');
          if (group && !group.open) group.querySelector('summary')?.click();
        })()`);
          await h.waitFor(`Boolean(document.querySelector('main.conversation .subagent-item'))`);
          await cdp.clickSelector("main.conversation .subagent-item");
          await h.waitFor(
            `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_DONE_SUB_ID)} && document.getElementById('related-session-back')?.hidden === false && getComputedStyle(document.querySelector('main.conversation')).transform === 'none'`,
          );
          await cdp.clickSelector("#related-session-back");
          await h.waitFor(
            `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_PARENT_ID)} && !document.querySelector('.related-session-exit-layer')`,
          );
          assert.equal(
            await cdp.eval(`Boolean(document.querySelector('.subagents-mobile'))`),
            false,
            "从正文卡片进详情返回后不得误弹出列表页",
          );
          assert.equal(
            await cdp.eval(`document.querySelector('.session-related-menu-layer')?.hidden === true`),
            true,
            "原菜单关闭时从正文卡片返回不得自动重开菜单",
          );

          // 4) 手机窄屏 Codex 主会话：测试侧边会话进出 + 文件/变更/后台任务覆盖冻结 + 列表页快速返回竞态（50ms 内不跳过列表页）
          mock.state.onReadThread = null;
          await h.openThreadInTarget(MATRIX_TARGETS[2], PARENT_ID, "父会话初始正文");
          await cdp.clickSelector("#open-session-tools");
          await h.waitFor(
            `Boolean(document.querySelector('.session-related-menu [data-menu-key="open-subagents-list"]') && document.querySelector('.session-related-menu [data-menu-key="side:${CODEX_PARITY_ID}"]'))`,
          );

          // 4a) 手机进入侧边会话再返回，原主会话菜单的侧边/子智能体条目不得清空
          await installMenuWatch();
          await cdp.clickSelector(`.session-related-menu [data-menu-key="side:${CODEX_PARITY_ID}"]`);
          await h.waitFor(
            `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(CODEX_PARITY_ID)} && document.getElementById('related-session-back')?.hidden === false && getComputedStyle(document.querySelector('main.conversation')).transform === 'none'`,
          );
          await cdp.clickSelector("#related-session-back");
          await h.waitFor(
            `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(PARENT_ID)} && !document.querySelector('.related-session-exit-layer') && document.querySelector('.session-related-menu-layer')?.inert === false`,
          );
          const sideFlowDrops = await cdp.eval(`window.__menuDrops`);
          assert.deepEqual(
            sideFlowDrops,
            [],
            `手机进出侧边会话期间，主会话菜单子智能体列表不得消失，实际=${JSON.stringify(sideFlowDrops)}`,
          );

          // 4b) 手机打开“变更”、“文件”与“后台任务”全屏页期间，下层菜单与主会话均应冻结 inert；
          //     并验证变更退出 250ms 动画窗口内立即打开文件页不会发生脏 inert 解锁或抢焦
          await cdp.clickSelector('.session-related-menu [data-menu-key="changes"]');
          await h.waitFor(`(() => {
          const panel = document.querySelector('.session-tools-screen.session-tools-visible:not(.subagents-mobile)');
          return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
        })()`);
          assert.deepEqual(
            await cdp.eval(`({
          menuInert: document.querySelector('.session-related-menu-layer')?.inert === true,
          convInert: document.querySelector('main.conversation')?.inert === true
        })`),
            { menuInert: true, convInert: true },
            "手机打开变更整页覆盖期间菜单与主会话均应冻结 inert",
          );
          await cdp.clickSelector(".session-tools-screen.session-tools-visible .session-tools-back");
          // 不等 250ms 变更退出动画完成，立即通过程序/菜单切到文件页，跨过 250ms 后校验主会话仍保持 inert=true 且未抢焦
          await new Promise(resolve => setTimeout(resolve, 25));
          await cdp.eval(`document.querySelector('.session-related-menu [data-menu-key="files"]')?.click()`);
          await h.waitFor(`(() => {
          const panel = document.querySelector('.session-files-screen.session-tools-visible');
          return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
        })()`);
          await new Promise(resolve => setTimeout(resolve, 320));
          assert.deepEqual(
            await cdp.eval(`({
          fileVisible: !!document.querySelector('.session-files-screen.session-tools-visible:not([hidden])'),
          menuInert: document.querySelector('.session-related-menu-layer')?.inert === true,
          convInert: document.querySelector('main.conversation')?.inert === true,
          activeId: document.activeElement?.id || ""
        })`),
            { fileVisible: true, menuInert: true, convInert: true, activeId: "" },
            "变更页 250ms 退出期内重入文件页不得解锁主会话或抢焦到 #open-session-tools",
          );
          await cdp.clickSelector(".session-files-screen.session-tools-visible .session-tools-back");
          await h.waitFor(
            `document.querySelector('.session-related-menu-layer')?.inert === false && document.querySelector('main.conversation')?.inert === false`,
          );

          await cdp.clickSelector('.session-related-menu [data-menu-key="task-records"]');
          await h.waitFor(`(() => {
          const panel = document.querySelector('.task-mobile.session-tools-visible');
          return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
        })()`);
          assert.deepEqual(
            await cdp.eval(`({
          menuInert: document.querySelector('.session-related-menu-layer')?.inert === true,
          convInert: document.querySelector('main.conversation')?.inert === true
        })`),
            { menuInert: true, convInert: true },
            "手机打开后台任务整页覆盖期间菜单与主会话均应冻结 inert",
          );
          await cdp.clickSelector(".task-mobile.session-tools-visible .session-tools-back");
          await h.waitFor(
            `!document.querySelector('.task-mobile') && document.querySelector('.session-related-menu-layer')?.inert === false && document.querySelector('main.conversation')?.inert === false`,
          );

          // 4c) 手机从 Codex 列表整页点击子智能体后立即返回（不等待慢读结束）仍须准确返回列表整页
          mock.state.onReadThread = async () => {
            await new Promise(resolve => setTimeout(resolve, 260));
            return null;
          };
          await cdp.clickSelector('.session-related-menu [data-menu-key="open-subagents-list"]');
          await h.waitFor(`(() => {
          const panel = document.querySelector('.subagents-mobile:not([hidden]).session-tools-visible');
          const row = panel?.querySelector('.subagent-list-row[data-subagent-id="${CODEX_DONE_SUB_ID}"]');
          return Boolean(panel && row && Math.abs(panel.getBoundingClientRect().left) < 1);
        })()`);
          await cdp.clickSelector(`.subagents-mobile .subagent-list-row[data-subagent-id="${CODEX_DONE_SUB_ID}"]`);
          await h.waitFor(
            `document.getElementById('related-session-back')?.hidden === false && document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(CODEX_DONE_SUB_ID)}`,
          );
          // 170ms 入场动画尚未完成、260ms 慢读尚未结束时立即触发原生返回：须取消待隐藏定时器且准确回到列表整页，跨过 260ms 后列表不得被残留定时器误隐藏
          await cdp.eval(`window.dispatchEvent(new CustomEvent('elves-native-back', { cancelable: true }))`);
          await h.waitFor(
            `Boolean(document.querySelector('.subagents-mobile:not([hidden]).session-tools-visible') && !document.querySelector('.related-session-exit-layer'))`,
            8000,
          );
          await new Promise(resolve => setTimeout(resolve, 260));
          assert.deepEqual(
            await cdp.eval(`(() => {
          const panel = document.querySelector('.subagents-mobile');
          return {
            hidden: panel?.hidden ?? null,
            inert: panel?.inert ?? null,
            suspendedClass: Boolean(panel?.classList?.contains('subagents-mobile-suspended')),
            visibleClass: Boolean(panel?.classList?.contains('session-tools-visible')),
            wsScrollLeft: document.querySelector('.workspace')?.scrollLeft ?? null,
          };
        })()`),
            { hidden: false, inert: false, suspendedClass: false, visibleClass: true, wsScrollLeft: 0 },
            "动画中段快速返回后，列表须保持可见可交互、不被残留 220ms 定时器误隐藏，且 .workspace 不发生横向偏移",
          );

          // 4d) 完整 H1 -> H2 -> H3（子智能体详情打开文件）-> 返回 H2 -> 返回 H1 -> 再进 H2/H3 后拉宽到桌面，点击返回不得死锁
          mock.state.onReadThread = null;
          await cdp.clickSelector(`.subagents-mobile .subagent-list-row[data-subagent-id="${CODEX_DONE_SUB_ID}"]`);
          await h.waitFor(
            `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(CODEX_DONE_SUB_ID)} && Boolean(document.querySelector('main.conversation a.local-file-reference')) && getComputedStyle(document.querySelector('main.conversation')).transform === 'none'`,
          );
          await cdp.clickSelector("main.conversation a.local-file-reference");
          await h.waitFor(`(() => {
          const panel = document.querySelector('.session-tools-file-screen.session-tools-visible');
          return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1 && (panel.textContent || '').includes('demo'));
        })()`);
          assert.equal(
            await cdp.eval(
              `document.querySelector('main.conversation')?.inert === true && document.querySelector('.session-related-menu-layer')?.inert === true`,
            ),
            true,
            "H3 文件页覆盖 H2 期间主面板与菜单均应保持 inert",
          );
          await cdp.clickSelector(".session-tools-file-screen.session-tools-visible .session-tools-back");
          await h.waitFor(
            `document.querySelector('main.conversation')?.inert === false && document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(CODEX_DONE_SUB_ID)}`,
          );
          assert.equal(
            await cdp.eval(`document.getElementById('related-session-back')?.getAttribute('aria-label')`),
            "返回子智能体列表",
            "H3 返回 H2 后仍须保留返回子智能体列表目标",
          );
          await cdp.clickSelector("#related-session-back");
          await h.waitFor(
            `Boolean(document.querySelector('.subagents-mobile:not([hidden]).session-tools-visible') && !document.querySelector('.related-session-exit-layer'))`,
            8000,
          );

          // 4e) H1 -> H2 -> H3（文件页）后拉宽窗口到桌面 1280x860：隐藏文件页、aria-label 切为“返回主会话”，点击返回不得卡死 relatedBackPending，且不挂载 .subagents-mobile
          await cdp.clickSelector(`.subagents-mobile .subagent-list-row[data-subagent-id="${CODEX_DONE_SUB_ID}"]`);
          await h.waitFor(
            `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(CODEX_DONE_SUB_ID)} && Boolean(document.querySelector('main.conversation a.local-file-reference')) && getComputedStyle(document.querySelector('main.conversation')).transform === 'none'`,
          );
          await cdp.clickSelector("main.conversation a.local-file-reference");
          await h.waitFor(`(() => {
          const panel = document.querySelector('.session-tools-file-screen.session-tools-visible');
          return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
        })()`);
          await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
          await h.waitFor(
            `!document.querySelector('.session-tools-file-screen.session-tools-visible') && document.getElementById('related-session-back')?.getAttribute('aria-label') === '返回主会话'`,
          );
          // 模拟在桌面宽屏停留触发一次关联会话 2s 轮询 reloadThread -> applyRelatedThreadMetadata -> syncThreadHash，
          // 确认已失效的 H3 returnToParent 绝不会被内存态复活，随后点返回仍不陷入 H3->H2 永久死锁
          const readsBeforePoll = mock.apiLog.filter(e => e.path === "/api/read/thread" && e.body?.threadId === CODEX_DONE_SUB_ID).length;
          await cdp.eval(`(async () => {
          const actions = await import('/core/actions.js');
          await actions.reloadThread();
        })()`);
          assert.ok(
            mock.apiLog.filter(e => e.path === "/api/read/thread" && e.body?.threadId === CODEX_DONE_SUB_ID).length > readsBeforePoll,
            "须真实完成一次跨断点后的 reloadThread 补读",
          );
          assert.equal(
            await cdp.eval(`history.state?.elvesRelatedSession?.returnToParent === true`),
            false,
            "跨断点补读后不得在已清理的 H3 历史条目上复活 returnToParent",
          );
          await cdp.clickSelector("#related-session-back");
          await h.waitFor(
            `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(PARENT_ID)} && !document.querySelector('.related-session-exit-layer') && document.getElementById('related-session-back')?.hidden === true`,
            8000,
          );
          assert.equal(
            await cdp.eval(`Boolean(document.querySelector('.subagents-mobile'))`),
            false,
            "H2/H3 窄转宽后点击返回不得挂载移动端列表整页",
          );
          assert.equal(
            await cdp.eval(`document.querySelector('main.conversation')?.inert === false`),
            true,
            "窄转宽返回主会话后主会话不得残留 inert",
          );

          // 4f) 缺失主会话 404 退回欢迎页：打开移动端变更页期间触发缺失，须关闭变更页且重选正常会话后仍可打开会话菜单
          const MISSING_MAIN_ID = "thread-missing-suite13";
          mock.state.threads.set(MISSING_MAIN_ID, {
            id: MISSING_MAIN_ID,
            title: "将被删除的主会话",
            backend: "codex",
            instanceId: "codex:local",
            cwd: "/workspace/parity",
            model: "gpt-5.4",
            reasoningEffort: "medium",
            status: { type: "idle" },
            hasUnreadTurn: false,
            readOnly: false,
            ephemeral: false,
            capabilities: { subagents: true, sideThreads: true },
            turns: [
              {
                id: "m13-t1",
                status: "completed",
                items: [{ id: "m13-a1", type: "agentMessage", status: "completed", text: "待缺失主会话正文" }],
              },
            ],
          });
          await h.bootPage(MATRIX_TARGETS[2]);
          await h.openThreadInTarget(MATRIX_TARGETS[2], MISSING_MAIN_ID, "待缺失主会话正文");
          await cdp.clickSelector("#open-session-tools");
          await h.waitFor(`Boolean(document.querySelector('.session-related-menu [data-menu-key="changes"]'))`);
          await cdp.clickSelector('.session-related-menu [data-menu-key="changes"]');
          await h.waitFor(`(() => {
          const panel = document.querySelector('.session-tools-screen.session-tools-visible:not(.subagents-mobile)');
          return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
        })()`);
          mock.state.threads.delete(MISSING_MAIN_ID);
          await cdp.eval(`(async () => {
          const rel = await import('/features/session/related.js');
          await rel.clearMissingThreadSelection(${JSON.stringify(MISSING_MAIN_ID)});
        })()`);
          await h.waitFor(
            `!document.querySelector('.session-tools-screen.session-tools-visible') && document.querySelector('main.conversation')?.inert === false`,
          );
          await h.openThreadInTarget(MATRIX_TARGETS[2], PARENT_ID, "父会话初始正文");
          await cdp.clickSelector("#open-session-tools");
          await h.waitFor(
            `document.querySelector('.session-related-menu-layer')?.hidden === false && Boolean(document.querySelector('.session-related-menu [data-menu-key="open-subagents-list"]'))`,
          );

          // 4g) 跨断点路由不互锁：手机开变更页 -> 拉宽到桌面隐藏变更页 -> 缩窄回手机开后台任务页点返回 -> 不得复活旧变更页且主会话不得锁死 inert
          await cdp.clickSelector('.session-related-menu [data-menu-key="changes"]');
          await h.waitFor(`(() => {
          const panel = document.querySelector('.session-tools-screen.session-tools-visible:not(.subagents-mobile)');
          return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
        })()`);
          await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
          await h.waitFor(
            `!document.querySelector('.session-tools-screen.session-tools-visible:not(.subagents-mobile)') && document.querySelector('main.conversation')?.inert === false`,
          );
          assert.equal(
            await cdp.eval(`Boolean(history.state?.elvesTools)`),
            false,
            "跨断点隐藏变更页后应清除当前历史项的 elvesTools 路由键",
          );
          await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
          await h.waitFor(`Boolean(document.querySelector('.session-related-menu [data-menu-key="task-records"]'))`);
          await cdp.clickSelector('.session-related-menu [data-menu-key="task-records"]');
          await h.waitFor(`(() => {
          const panel = document.querySelector('.task-mobile.session-tools-visible');
          return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
        })()`);
          await cdp.clickSelector(".task-mobile.session-tools-visible .session-tools-back");
          await h.waitFor(`!document.querySelector('.task-mobile')`);
          await new Promise(resolve => setTimeout(resolve, 120));
          assert.deepEqual(
            await cdp.eval(`({
          changesRevived: !!document.querySelector('#session-tools-screen:not([hidden])'),
          convInert: document.querySelector('main.conversation')?.inert === true,
          menuInert: document.querySelector('.session-related-menu-layer')?.inert === true
        })`),
            { changesRevived: false, convInert: false, menuInert: false },
            "跨断点后再开后台任务返回不得复活旧变更页或将主会话永久锁死 inert",
          );

          // 5) PC 宽屏（1280x860）：常驻展开会话菜单切到 Codex 再切回 AGY（260ms 延迟），子智能体分组不得先置灰消失再弹出
          mock.state.onReadThread = null;
          await h.bootPage(MATRIX_TARGETS[0]);
          await h.openThreadInTarget(MATRIX_TARGETS[0], AGY_PARENT_ID, "AGY 导航验收正文");
          await cdp.clickSelector("#open-session-tools");
          await h.waitFor(`Boolean(document.querySelector('.session-related-menu [data-menu-key="open-subagents-list"]'))`);
          await h.openThreadInTarget(MATRIX_TARGETS[0], PARENT_ID, "父会话初始正文");
          mock.state.onReadThread = async body => {
            if (body?.threadId === AGY_PARENT_ID) await new Promise(resolve => setTimeout(resolve, 260));
            return null;
          };
          await cdp.eval(`(() => {
          window.__pcAgyDisabledDuringSwitch = false;
          const menu = document.querySelector('.session-related-menu');
          window.__pcSwitchObserver?.disconnect();
          window.__pcSwitchObserver = new MutationObserver(() => {
            const cur = document.querySelector('main.conversation')?.dataset.threadId;
            if (cur === ${JSON.stringify(AGY_PARENT_ID)}) {
              const subGroup = menu?.querySelector('section[aria-label="子智能体"]');
              if (subGroup?.classList.contains('session-related-menu-disabled')) {
                window.__pcAgyDisabledDuringSwitch = true;
              }
            }
          });
          if (menu) window.__pcSwitchObserver.observe(menu, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
        })()`);
          await h.openThreadInTarget(MATRIX_TARGETS[0], AGY_PARENT_ID, "AGY 导航验收正文");
          await h.waitFor(`Boolean(document.querySelector('.session-related-menu [data-menu-key="open-subagents-list"]'))`);
          const pcDisabled = await cdp.eval(`window.__pcAgyDisabledDuringSwitch`);
          assert.equal(pcDisabled, false, "PC 切回曾加载的 AGY 会话期间，会话菜单子智能体分组不得闪现置灰禁用态");

          assert.equal(cdp.exceptions.length, 0, `[Suite-13] 不得有未捕获运行时异常：${cdp.exceptions.join(" | ")}`);
        } finally {
          mock.state.onReadThread = null;
          mock.resetThreads();
        }
      });
  } finally {
    mock?.closeAllWs();
    if (browser) await browser.close();
    if (mock) await new Promise(resolve => mock.server.close(resolve));
  }
});
