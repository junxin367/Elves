// 主/侧对等矩阵真实浏览器回归测试公共辅助设施（真实 index.html + mock HTTP/WS + Headless Chromium CDP）。
// 所有无头浏览器进程统一经 ./harness-browser-launcher.mjs 的 launchHeadlessBrowserProcess 启动，
// 所有静态资产统一经 ./harness-browser-static-server.mjs 的 serveHarnessStaticAsset 按 HTTP 伺服。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { CdpClient, createWsFrameDecoder, encodeWsTextFrame } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { DEFAULT_HARNESS_MIME_TYPES, serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";
import "./harness-test-safety.mjs";

export { CdpClient, DEFAULT_HARNESS_MIME_TYPES };

const repoRoot = path.resolve(import.meta.dirname, "..");
const assetRoot = path.join(repoRoot, "assets/harness");

export const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

export async function findChromiumExecutable() {
  return findHeadlessBrowserExecutable();
}

async function connectCdpSession(pageWsUrl, onClose, viewport = null) {
  const cdp = new CdpClient(pageWsUrl);
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    if (viewport) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: viewport.deviceScaleFactor ?? 1,
        mobile: viewport.mobile ?? false,
      });
    }
  } catch (err) {
    cdp.close();
    await onClose();
    throw err;
  }

  return {
    cdp,
    async close() {
      cdp.close();
      await onClose();
    },
  };
}

export async function openIsolatedCdpPage(launched, viewport = null) {
  const page = await launched.openIsolatedPage();
  return connectCdpSession(page.pageWsUrl, () => page.close(), viewport);
}

export async function launchHeadlessBrowser(exePath, { prefix = "elves-pane-parity-", windowSize = "1280,860" } = {}) {
  const launched = await launchHeadlessBrowserProcess({
    executablePath: exePath,
    prefix,
    windowSize,
  });
  const session = await connectCdpSession(launched.pageWsUrl, () => launched.close());

  return {
    cdp: session.cdp,
    openIsolatedPage(viewport = null) {
      return openIsolatedCdpPage(launched, viewport);
    },
    close: session.close,
  };
}

export async function waitForPageCondition(cdp, condition, { timeoutMs = 7000, intervalMs = 15, onTimeout = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = typeof condition === "function" ? await condition() : await cdp.eval(condition);
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  if (typeof onTimeout === "function") {
    throw new Error(await onTimeout());
  }
  const label = typeof condition === "function" ? condition.toString() : String(condition);
  throw new Error(`等待真实页面条件超时：${label}\nexceptions=${JSON.stringify(cdp.exceptions)}`);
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

const DEFAULT_THREAD_PROFILES = {
  codex: { instanceId: "codex:local", model: "gpt-5.4", reasoningEffort: "medium" },
  claude: { instanceId: "claude:local", model: "claude-sonnet-4-5", reasoningEffort: "medium" },
  antigravity: { instanceId: "antigravity:local", model: "gemini-4-neon", reasoningEffort: "high" },
};

export function createMockTurn({ id, status = "completed", userId = "", userText = "", agentId = "", agentText = "", agentStatus = status, middleItems = [] }) {
  const items = [];
  if (userId) {
    items.push({ id: userId, type: "userMessage", status: "completed", content: [{ type: "text", text: userText }] });
  }
  if (middleItems.length > 0) {
    items.push(...middleItems);
  }
  if (agentId) {
    items.push({ id: agentId, type: "agentMessage", status: agentStatus, text: agentText });
  }
  return { id, status, items };
}

export function createMockThread({
  id,
  title,
  backend = "codex",
  cwd = "/workspace/parity",
  status = { type: "idle" },
  hasUnreadTurn = false,
  readOnly = false,
  ephemeral = false,
  capabilities = { subagents: true, sideThreads: true },
  turns = [],
  ...extra
}) {
  const profile = DEFAULT_THREAD_PROFILES[backend] || DEFAULT_THREAD_PROFILES.codex;
  return {
    id,
    title,
    backend,
    instanceId: profile.instanceId,
    cwd,
    model: profile.model,
    reasoningEffort: profile.reasoningEffort,
    status,
    hasUnreadTurn,
    readOnly,
    ephemeral,
    capabilities,
    turns,
    ...extra,
  };
}

export function createMockSideThread({
  parentThreadId = PARENT_ID,
  sideHistoryVersion = 1,
  capabilities = { subagents: false, sideThreads: true, goalComposer: true, compact: true },
  ...options
}) {
  return createMockThread({
    viewKind: "side",
    parentThreadId,
    sideHistoryVersion,
    capabilities,
    ...options,
  });
}

export function createMockSubagentThread({
  title,
  agentName = title,
  parentThreadId,
  readOnly = true,
  capabilities = { subagents: true, sideThreads: false },
  ...options
}) {
  return createMockThread({
    title,
    agentName,
    viewKind: "subagent",
    parentThreadId,
    readOnly,
    capabilities,
    ...options,
  });
}

export function buildMockThreadView(entry) {
  const { turns: _t, olderTurns: _o, transcriptEvents: _te, ...rest } = entry;
  return { ...rest };
}

export function buildMockSidebarResponse({
  projects = [],
  recent = [],
  preferences = { mode: "list", sort: "updated_at" },
  pinnedThreads = [],
  hasMoreRecent = false,
  unreadSideThreads = [],
} = {}) {
  return {
    status: 200,
    body: {
      preferences,
      projects,
      pinnedThreads,
      recent,
      hasMoreRecent,
      unreadSideThreads,
    },
  };
}

export function completeMockSendAction(threads, body, requestId, { turnId = `turn-sent-${Date.now()}-${Math.random().toString(16).slice(2, 6)}` } = {}) {
  const entry = threads.get(body.threadId);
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

export async function readJsonRequestBody(req) {
  let bodyText = "";
  for await (const chunk of req) bodyText += chunk.toString("utf8");
  return bodyText ? JSON.parse(bodyText) : {};
}

export function buildCompletedActionReply(headers = {}, prefix = "act", result = { ok: true }) {
  const requestId = headers["idempotency-key"] || `${prefix}-${Date.now()}`;
  return { status: 200, body: { requestId, state: "completed", result } };
}

export async function startHarnessMockServer({
  serverId = "mock-srv-1",
  handleApi,
  enableSse = false,
  onHttpReply = null,
  onRpcReply = null,
  onBeforeClose = null,
}) {
  const wsClients = new Set();
  const sseClients = new Set();

  function pushEvent(event) {
    const raw = JSON.stringify(event);
    if (wsClients.size > 0 || !enableSse) {
      const frame = encodeWsTextFrame(raw);
      for (const sock of [...wsClients]) {
        try {
          sock.write(frame);
        } catch {
          wsClients.delete(sock);
        }
      }
      return;
    }
    for (const res of [...sseClients]) {
      try {
        res.write(`data: ${raw}\n\n`);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const context = { pushEvent };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (enableSse && reqUrl.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ method: "remote/connected", params: { serverId } })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (reqUrl.pathname.startsWith("/api/")) {
      const body = await readJsonRequestBody(req);
      const reply = await handleApi(reqUrl.pathname, body, req.headers || {}, context);
      res.writeHead(reply.status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(reply.body));
      onHttpReply?.({ req, pathname: reqUrl.pathname, reply });
      return;
    }
    await serveHarnessStaticAsset(res, reqUrl.pathname, {
      assetRoot,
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
        const reply = await handleApi(apiPath, msg.payload || {}, {}, context);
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
        onRpcReply?.({ pathname: apiPath, reply });
      }
    });
    socket.on("data", decode);
    socket.on("close", () => wsClients.delete(socket));
    socket.on("error", () => wsClients.delete(socket));
    try {
      socket.write(encodeWsTextFrame(JSON.stringify({ method: "remote/connected", params: { serverId } })));
    } catch {}
  });

  function closeAllWs() {
    for (const sock of [...wsClients]) {
      try {
        sock.destroy();
      } catch {}
    }
    wsClients.clear();
  }

  async function close() {
    onBeforeClose?.();
    closeAllWs();
    for (const res of [...sseClients]) {
      try {
        res.end();
      } catch {}
    }
    sseClients.clear();
    await new Promise(resolve => server.close(resolve));
  }

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    origin: `http://127.0.0.1:${port}`,
    pushEvent,
    closeAllWs,
    close,
  };
}

function createClaudeInitialTurns() {
  return [
    createMockTurn({
      id: "cl-turn-1",
      userId: "cl-u1",
      userText: "Claude 起始问题",
      agentId: "cl-a1",
      agentText: "Claude 初始回复",
    }),
  ];
}

export function buildInitialThreads() {
  const entries = [
    createMockThread({
      id: PARENT_ID,
      title: "父主会话",
      capabilities: { subagents: true, sideThreads: true, goalComposer: true, compact: true, messageEditHistory: true },
      turns: [
        createMockTurn({
          id: "parent-turn-1",
          userId: "p-u1",
          userText: "父会话起始消息",
          agentId: "p-a1",
          agentText: "父会话初始正文",
        }),
      ],
    }),
    createMockSideThread({
      id: CODEX_PARITY_ID,
      title: "对等核心线程",
      capabilities: { subagents: false, sideThreads: true, goalComposer: true, compact: true, queue: true },
      turns: [
        createMockTurn({
          id: "c-turn-1",
          userId: "c-u1",
          userText: "对等初始问题",
          agentId: "c-a1",
          agentText: "保留基底消息",
        }),
      ],
    }),
    createMockSideThread({
      id: CLAUDE_PARITY_ID,
      title: "Claude 计划对等线程",
      backend: "claude",
      capabilities: { subagents: false, sideThreads: true, goalComposer: false, compact: true, queue: false },
      turns: createClaudeInitialTurns(),
    }),
    createMockThread({
      id: CLAUDE_PARENT_ID,
      title: "Claude 父主会话",
      backend: "claude",
      capabilities: { subagents: true, sideThreads: false, goalComposer: false, compact: true, queue: false },
      turns: [createMockTurn({ id: "clp-turn-1", agentId: "clp-a1", agentText: "Claude 父会话正文" })],
    }),
    createMockSubagentThread({
      id: CLAUDE_SUBAGENT_ID,
      title: "Claude 子代理计划线程",
      parentThreadId: CLAUDE_PARENT_ID,
      backend: "claude",
      turns: createClaudeInitialTurns(),
    }),
    createMockSideThread({
      id: EXPIRED_PARITY_ID,
      title: "已过期临时侧边",
      readOnly: true,
      ephemeral: true,
      sideThreadExpired: true,
      capabilities: { subagents: false, sideThreads: true },
      olderTurns: [createMockTurn({ id: "exp-turn-0", agentId: "exp-a0", agentText: "更早分页旧消息" })],
      turns: [createMockTurn({ id: "exp-turn-1", agentId: "exp-a1", agentText: "过期前保留末轮消息" })],
    }),
    createMockSideThread({
      id: REQUEST_PARITY_ID,
      title: "审批请求对等线程",
      status: { type: "active" },
      requestsKnown: false,
      requests: [
        { id: "req-done-p0", method: "item/commandExecution/requestApproval", params: { command: "echo done-p0" } },
        { id: "req-keep-p0", method: "item/commandExecution/requestApproval", params: { command: "echo keep-p0" } },
      ],
      turns: [createMockTurn({ id: "req-turn-1", status: "inProgress", agentId: "req-a1", agentText: "审批等待正文" })],
    }),
    createMockSideThread({
      id: COMPACT_PARITY_ID,
      title: "压缩锁定对等线程",
      compaction: { state: "running", turnId: "cmp-turn-1", itemId: "cmp-item-1" },
      turns: [createMockTurn({ id: "cmp-turn-1", agentId: "cmp-a1", agentText: "压缩中基底消息" })],
    }),
    createMockSideThread({
      id: NOGOAL_PARITY_ID,
      title: "禁目标对等线程",
      capabilities: { subagents: false, sideThreads: true, goalComposer: false, compact: true },
      nativeCapabilities: { goal: false, compact: true },
      turns: [createMockTurn({ id: "ng-turn-1", agentId: "ng-a1", agentText: "禁目标基底消息" })],
    }),
    createMockThread({
      id: OTHER_THREAD_ID,
      title: "无关第三会话",
      turns: [createMockTurn({ id: "other-turn-1", agentId: "other-a1", agentText: "无关会话初始文本" })],
    }),
  ];
  return new Map(entries.map(entry => [entry.id, entry]));
}

export async function startParityMockServer() {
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

  async function resolveThreadRead(hook, body, buildResponse) {
    if (typeof hook === "function") {
      const custom = await hook(body);
      if (custom) return custom;
    }
    const entry = state.threads.get(body.threadId);
    if (!entry) return { status: 404, body: { message: `unknown thread: ${body.threadId}` } };
    return buildResponse(entry);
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
      return buildMockSidebarResponse({
        projects: [{ id: "proj-parity", name: "parity", path: "/workspace/parity", threads: [] }],
        recent,
      });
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
      return resolveThreadRead(state.onReadThread, body, entry => ({
        status: 200,
        body: { thread: buildMockThreadView(entry) },
      }));
    }
    if (pathname === "/api/read/history") {
      return resolveThreadRead(state.onReadHistory, body, entry => {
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
      });
    }
    if (pathname === "/api/read/queue") {
      return resolveThreadRead(state.onReadQueue, body, entry => ({
        status: 200,
        body: {
          ok: true,
          threadId: body.threadId,
          queuedMessages: Array.isArray(entry.queuedMessages) ? entry.queuedMessages : [],
          queuedEdits: Array.isArray(entry.queuedEdits) ? entry.queuedEdits : [],
          ...(typeof entry.queueEpoch === "string" ? { queueEpoch: entry.queueEpoch } : {}),
          ...(Number.isSafeInteger(entry.queueRevision) ? { queueRevision: entry.queueRevision } : {}),
        },
      }));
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
      return buildCompletedActionReply(headers, "stop");
    }
    if (pathname === "/api/action/send") {
      const requestId = headers["idempotency-key"] || `send-${Date.now()}`;
      if (typeof state.onSendAction === "function") return await state.onSendAction(body, requestId);
      return completeMockSendAction(state.threads, body, requestId);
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
      return buildCompletedActionReply(headers, "act");
    }
    return { status: 200, body: { ok: true } };
  }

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

  const mockServer = await startHarnessMockServer({
    serverId: "parity-srv-1",
    handleApi,
  });

  return {
    ...mockServer,
    state,
    apiLog,
    resetThreads,
    waitForApi,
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
    return waitForPageCondition(cdp, expr, {
      timeoutMs,
      intervalMs: 15,
      onTimeout: async () => {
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
        return `等待页面条件超时：${expr}\ndiag=${JSON.stringify(diag)}\nexceptions=${JSON.stringify(cdp.exceptions)}\napiTail=${JSON.stringify(mock.apiLog.slice(-10))}`;
      },
    });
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
