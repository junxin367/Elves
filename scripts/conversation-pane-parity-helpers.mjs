// 主/侧对等矩阵真实浏览器回归测试公共辅助设施（真实 index.html + mock HTTP/WS + Headless Chromium CDP）。
// 所有无头浏览器进程统一经 ./harness-browser-launcher.mjs 的 launchHeadlessBrowserProcess 启动，
// 所有静态资产统一经 ./harness-browser-static-server.mjs 的 serveHarnessStaticAsset 按 HTTP 伺服。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";
import "./harness-test-safety.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const assetRoot = path.join(repoRoot, "assets/harness");

export const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

export const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

export async function findChromiumExecutable() {
  return findHeadlessBrowserExecutable();
}

export class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.eventListeners = new Map();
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
      if (msg.method && this.eventListeners.has(msg.method)) {
        for (const listener of [...this.eventListeners.get(msg.method)]) {
          try {
            listener(msg.params || {});
          } catch {}
        }
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
  }

  on(method, handler) {
    let listeners = this.eventListeners.get(method);
    if (!listeners) {
      listeners = new Set();
      this.eventListeners.set(method, listeners);
    }
    listeners.add(handler);
    return () => {
      listeners.delete(handler);
      if (listeners.size === 0) this.eventListeners.delete(method);
    };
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

  async navigateAndWaitLoad(url, timeoutMs = 15000) {
    await this.ready;
    let settled = false;
    let timer = null;
    let offLoad = null;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (offLoad) {
        offLoad();
        offLoad = null;
      }
    };
    // 在发送 Page.navigate 之前先注册 Page.loadEventFired 监听，避免并发高负载下 waitFor 误命中上一页面残余 DOM
    const loadFired = new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      timer = setTimeout(() => finish(reject, new Error(`CDP timeout waiting for Page.loadEventFired: ${url}`)), timeoutMs);
      offLoad = this.on("Page.loadEventFired", params => finish(resolve, params));
    });
    let navResult;
    try {
      navResult = await this.send("Page.navigate", { url });
      if (navResult?.errorText) {
        throw new Error(`CDP Page.navigate failed (${url}): ${navResult.errorText}`);
      }
      if (!navResult?.loaderId) {
        await this.send("Page.reload", { ignoreCache: true });
      }
    } catch (err) {
      settled = true;
      cleanup();
      throw err;
    }
    await loadFired;
    return navResult;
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
  }

  close() {
    this.eventListeners.clear();
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      entry.reject(new Error("CDP client closed"));
    }
    try {
      this.ws.close();
    } catch {}
  }
}

export async function launchHeadlessBrowser(exePath) {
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
    async openIsolatedPage() {
      const page = await launched.openIsolatedPage();
      const pageCdp = new CdpClient(page.pageWsUrl);
      try {
        await pageCdp.send("Page.enable");
        await pageCdp.send("Runtime.enable");
      } catch (err) {
        pageCdp.close();
        await page.close();
        throw err;
      }
      return {
        cdp: pageCdp,
        async close() {
          pageCdp.close();
          await page.close();
        },
      };
    },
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

export const PARENT_ID = "thread-parent-parity";
export const CLAUDE_PARENT_ID = "claude-22222222-3333-4444-5555-666666666666";
export const CLAUDE_SUBAGENT_ID = "claude-agent-22222222-3333-4444-5555-666666666666-sub1";
export const CODEX_PARITY_ID = "side-parity-codex";
export const CLAUDE_PARITY_ID = "claude-11111111-2222-3333-4444-555555555555";
export const EXPIRED_PARITY_ID = "side-parity-expired";
export const REQUEST_PARITY_ID = "side-parity-requests";
export const COMPACT_PARITY_ID = "side-parity-compact";
export const NOGOAL_PARITY_ID = "side-parity-nogoal";
export const OTHER_THREAD_ID = "thread-unrelated-parity";

export function buildInitialThreads() {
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

export async function startParityMockServer() {
  const wsClients = new Set();
  const apiLog = [];
  const apiWaiters = new Set();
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
    const logEntry = { path: pathname, body, time: Date.now() };
    apiLog.push(logEntry);
    if (apiWaiters.size > 0) {
      for (const waiter of [...apiWaiters]) {
        try {
          if (waiter.predicate(logEntry, apiLog)) {
            waiter.resolve(logEntry);
          }
        } catch {}
      }
    }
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
        .filter(t => t.viewKind === "subagent" && t.parentThreadId === body.threadId && t.id !== CLAUDE_SUBAGENT_ID && t.status?.type !== "active")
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
    socket.write("HTTP/1.1 101 Switching Protocols\r\n" + "Upgrade: websocket\r\n" + "Connection: Upgrade\r\n" + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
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

  function waitForApi(predicate, { timeoutMs = 5000, fromIndex = 0, label = "API 请求" } = {}) {
    for (let i = fromIndex; i < apiLog.length; i++) {
      if (predicate(apiLog[i], apiLog)) return Promise.resolve(apiLog[i]);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const waiter = {
        predicate,
        resolve: entry => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          apiWaiters.delete(waiter);
          resolve(entry);
        },
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        apiWaiters.delete(waiter);
        reject(new Error(`等待 mock ${label} 超时（${timeoutMs}ms），apiTail=${JSON.stringify(apiLog.slice(-10))}`));
      }, timeoutMs);
      apiWaiters.add(waiter);
    });
  }

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    origin: `http://127.0.0.1:${port}`,
    state,
    apiLog,
    resetThreads,
    pushEvent,
    waitForApi,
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
export const MATRIX_TARGETS = [
  { id: "pc-main", label: "PC主面板(1280×860)", width: 1280, height: 860, mobile: false, mode: "main" },
  { id: "pc-side", label: "PC侧边面板(1280×860)", width: 1280, height: 860, mobile: false, mode: "side" },
  { id: "mobile-main", label: "手机主面板(390×844)", width: 390, height: 844, mobile: true, mode: "main" },
  { id: "mobile-side", label: "手机侧边整页(390×844)", width: 390, height: 844, mobile: true, mode: "mobile-side" },
];

export function createPageHelpers(cdp, mock, { bringToFront: defaultBringToFront = true } = {}) {
  let lastMobileOverride = null;
  let bootSeq = 0;

  async function waitFor(expr, timeoutMs = 7000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await cdp.eval(expr);
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 15));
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

  async function bootPage(target, { bringToFront = defaultBringToFront } = {}) {
    cdp.exceptions.length = 0;
    const isFirstBoot = bootSeq === 0;
    // 在重新加载 index.html 前先清理同源存储，避免上一个子用例的 pending 回执或会话草稿污染冷启动
    if (!isFirstBoot) {
      await cdp.eval(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} })()`).catch(() => {});
    }
    if (lastMobileOverride !== null && lastMobileOverride !== target.mobile) {
      await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    }
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: target.width,
      height: target.height,
      deviceScaleFactor: target.mobile ? 2 : 1,
      mobile: target.mobile,
    });
    lastMobileOverride = target.mobile;
    if (!target.mobile) {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
    }
    if (bringToFront) {
      await cdp.send("Page.bringToFront").catch(() => {});
    }
    if (!isFirstBoot) {
      await cdp.send("Page.stopLoading").catch(() => {});
    }
    // 使用递增查询参数确保每次 bootPage 都是独立文档导航，避免同 URL 去 hash 触发二次 Page.reload 或 ERR_ABORTED
    await cdp.navigateAndWaitLoad(`${mock.origin}/index.html?boot=${++bootSeq}`);
    // 确认主面板已挂载、WebSocket 已建连（connected===true）且侧栏列表加载就绪，避免推送首条 WS 事件时尚未建连
    await waitFor(`(async () => {
      const main = document.querySelector("main.conversation");
      if (!main || main.dataset.paneMode !== "main" || !main.dataset.paneId) return false;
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
    const menuOpen = await cdp.eval(`(() => {
      const layer = document.querySelector(".session-related-menu-layer");
      return Boolean(layer && layer.hidden !== true);
    })()`);
    if (menuOpen) {
      await cdp.eval(`import("/features/shell-state.js").then(m => m.sessionMenu?.close?.(false, true, { immediate: true }))`).catch(() => {});
      await waitFor(`(() => {
        const layer = document.querySelector(".session-related-menu-layer");
        return !layer || layer.hidden === true;
      })()`);
    }
    await cdp.clickSelector("#open-session-tools");
    const menuBtnSel = `.session-related-menu button[data-menu-key=${JSON.stringify(`${menuPrefix}:${threadId}`)}]`;
    await waitFor(`(() => {
      const layer = document.querySelector(".session-related-menu-layer");
      const btn = document.querySelector(${JSON.stringify(menuBtnSel)});
      if (!layer || layer.hidden || layer.inert || !btn || btn.disabled) return false;
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(topEl && (topEl === btn || btn.contains(topEl)));
    })()`);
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
      await cdp.eval(`import("/features/shell-state.js").then(m => m.sessionMenu?.close?.(false, true, { immediate: true }))`).catch(() => {});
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
    await cdp.eval(`import("/features/shell-state.js").then(m => m.sessionMenu?.close?.(false, true, { immediate: true }))`).catch(() => {});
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

export function shouldRunParityTag(...tags) {
  const onlyTag = process.env.ELVES_PARITY_ONLY || "";
  if (!onlyTag) return true;
  return tags.includes(onlyTag);
}

export function runParitySuite(suiteTitle, fn, { concurrency = 1 } = {}) {
  const maxConcurrency = Number.isInteger(concurrency) && concurrency > 1 ? concurrency : 1;
  test(suiteTitle, { concurrency: maxConcurrency }, async t => {
    const exePath = await findChromiumExecutable();
    if (!exePath) {
      assert.fail("受阻：当前环境未检测到 Chrome/Edge 可执行文件，无法执行真实浏览器对等矩阵");
    }

    let mock = null;
    let browser = null;
    const extraSessions = [];

    async function openIsolatedSession() {
      const isoMock = await startParityMockServer();
      let isoPage = null;
      try {
        isoPage = await browser.openIsolatedPage();
      } catch (err) {
        isoMock.closeAllWs();
        await new Promise(resolve => isoMock.server.close(resolve));
        throw err;
      }
      const isoHelpers = createPageHelpers(isoPage.cdp, isoMock, { bringToFront: false });
      const entry = {
        cdp: isoPage.cdp,
        mock: isoMock,
        h: isoHelpers,
        closed: false,
        async close() {
          if (entry.closed) return;
          entry.closed = true;
          isoMock.closeAllWs();
          await isoPage.close();
          await new Promise(resolve => isoMock.server.close(resolve));
        },
      };
      extraSessions.push(entry);
      return entry;
    }

    try {
      mock = await startParityMockServer();
      browser = await launchHeadlessBrowser(exePath);
      const { cdp } = browser;
      const h = createPageHelpers(cdp, mock, { bringToFront: maxConcurrency === 1 });

      // 同一共享浏览器进程内按独立 BrowserContext + 独立 mock 服务的槽位池，供 concurrency > 1 的子测试安全并行
      const pool = [{ cdp, mock, h }];
      for (let i = 1; i < maxConcurrency; i++) {
        pool.push(await openIsolatedSession());
      }
      const freeSlots = [...pool];
      const slotWaiters = [];
      const acquireSlot = () =>
        freeSlots.length > 0
          ? Promise.resolve(freeSlots.shift())
          : new Promise(resolve => {
              slotWaiters.push(resolve);
            });
      const releaseSlot = slot => {
        if (slotWaiters.length > 0) {
          slotWaiters.shift()(slot);
        } else {
          freeSlots.push(slot);
        }
      };

      const queuedSubtests = [];
      const subtest = (name, runner, { weight = 0 } = {}) => {
        queuedSubtests.push({ name, runner, weight, index: queuedSubtests.length });
      };

      await fn(t, { cdp, mock, h, browser, openIsolatedSession, subtest, shouldRun: shouldRunParityTag });
      if (queuedSubtests.length > 0) {
        const ordered = [...queuedSubtests].sort((a, b) => b.weight - a.weight || a.index - b.index);
        await Promise.all(
          ordered.map(({ name, runner }) =>
            t.test(name, async subT => {
              const slot = await acquireSlot();
              try {
                await runner(slot, subT);
              } finally {
                releaseSlot(slot);
              }
            }),
          ),
        );
      }
    } finally {
      await Promise.allSettled(extraSessions.map(entry => entry.close()));
      mock?.closeAllWs();
      if (browser) await browser.close();
      if (mock) await new Promise(resolve => mock.server.close(resolve));
    }
  });
}
