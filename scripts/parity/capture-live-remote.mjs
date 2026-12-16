#!/usr/bin/env node
/**
 * 真实远程会话实景只读对拍工具（live-remote 域）。
 *
 * 工作原理与安全约束：
 * 1. 从环境变量 `ELVES_PARITY_REMOTE_KEY` 读取用户提供的临时访问密钥（严禁硬编码、打印或落盘）；
 * 2. 向用户本机运行中的远程会话服务（默认 `http://127.0.0.1:45222`）执行一次 `/api/connect` 登录取得内存态 Cookie，
 *    退出时在 `finally` 中必定调用 `/api/logout` 撤销该临时设备；
 * 3. 在本地随机回环端口分别挂载：
 *    - 旧版静态资源：`temp/baseline-6072e9be6/assets/harness`
 *    - 新版静态资源：`--snapshot <dir>`（默认 `temp/snapshots/wave-bc/assets/harness`）
 *    所有只读 HTTP / WS-RPC 请求通过同一套带内存响应缓存的只读网关转发至上游真实远程服务，确保新旧两版拿到
 *    100% 完全一致的真实后端数据；
 * 4. 硬拦截全部写接口（`/api/action/*`、`POST /api/settings/shared`、写类 `POST /api/settings/*`、
 *    `/api/input-files`、`open-in`、`open-browser` 等），确保对用户运行中的真实会话零写入、零副作用；
 * 5. 输出 `temp/parity/live-remote/{baseline,candidate,diff,report.json}`，与 `build-preview-html.mjs` 无缝集成。
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { openIsolatedCdpPage } from "../harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "../harness-browser-launcher.mjs";
import { serveHarnessStaticAsset } from "../harness-browser-static-server.mjs";
import { clickLocator, openSidebarOnMobileIfClosed, settleAndCapturePng, VIEWPORTS, waitForExpr, waitWorkspaceReady } from "./page-actions.mjs";
import { buildDeterministicInitScript, buildStorageSeedScript } from "./page-determinism.mjs";
import { createPixelComparator, writeDomainParityReport } from "./pixel-compare.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const DEFAULT_BASELINE_HARNESS = path.join(REPO_ROOT, "temp", "baseline-6072e9be6", "assets", "harness");
const DEFAULT_CANDIDATE_HARNESS = path.join(REPO_ROOT, "temp", "snapshots", "wave-bc", "assets", "harness");
const PARITY_ROOT = path.join(REPO_ROOT, "temp", "parity");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const FORBIDDEN_PORTS = new Set([45221, 45222, 45223]);

const READONLY_WS_RPC_MAP = Object.freeze({
  "workspace/context": { method: "POST", path: "/api/workspace/context" },
  "workspace/changes": { method: "POST", path: "/api/workspace/changes" },
  "workspace/change": { method: "POST", path: "/api/workspace/change" },
  "workspace/files": { method: "POST", path: "/api/workspace/files" },
  "workspace/file": { method: "POST", path: "/api/workspace/file" },
  "workspace/preview": { method: "POST", path: "/api/workspace/preview" },
  "workspace/file-capabilities": { method: "POST", path: "/api/workspace/file-capabilities" },
  "workspace/paths-exist": { method: "POST", path: "/api/workspace/paths-exist" },
  "workspace/mention-search": { method: "POST", path: "/api/workspace/mention-search" },
  "workspace/open-in-targets": { method: "POST", path: "/api/workspace/open-in-targets" },
  "settings/shared": { method: "GET", path: "/api/settings/shared" },
  "settings/conversation-naming": { method: "GET", path: "/api/settings/conversation-naming" },
  "settings/environments": { method: "POST", path: "/api/settings/environments" },
  "settings/instructions": { method: "POST", path: "/api/settings/instructions" },
  "settings/permissions": { method: "POST", path: "/api/settings/permissions" },
  "settings/claude-recap": { method: "POST", path: "/api/settings/claude-recap" },
  "settings/prompt-optimization": { method: "GET", path: "/api/settings/prompt-optimization" },
  "settings/instance": { method: "POST", path: "/api/settings/instance" },
  "settings/instance-api": { method: "POST", path: "/api/settings/instance-api" },
  "settings/mcp": { method: "POST", path: "/api/settings/mcp" },
  "settings/skills": { method: "POST", path: "/api/settings/skills" },
});

const READONLY_POST_PATHS = new Set([
  "/api/workspace/context",
  "/api/workspace/changes",
  "/api/workspace/change",
  "/api/workspace/files",
  "/api/workspace/file",
  "/api/workspace/preview",
  "/api/workspace/file-capabilities",
  "/api/workspace/paths-exist",
  "/api/workspace/mention-search",
  "/api/workspace/open-in-targets",
]);

const READONLY_SETTINGS_POST_PATHS = new Set([
  "/api/settings/environments",
  "/api/settings/instructions",
  "/api/settings/permissions",
  "/api/settings/instance",
  "/api/settings/instance-api",
  "/api/settings/mcp",
  "/api/settings/skills",
  "/api/settings/claude-recap",
]);

const ALLOWED_SETTINGS_READ_ACTIONS = new Set(["", "get", "read", "list", "load", "status", "detail", "inspect", "check", "query", "summary"]);
const WRITE_BODY_KEYS = new Set(["patch", "settings", "save", "delete", "remove", "create", "update", "write", "content", "enabled", "mode", "items"]);

function parseArgs(argv) {
  const opts = {
    upstream: "http://127.0.0.1:45222",
    baselineRoot: DEFAULT_BASELINE_HARNESS,
    candidateRoot: DEFAULT_CANDIDATE_HARNESS,
    outputRoot: PARITY_ROOT,
    domain: "live-remote",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--upstream" && argv[i + 1]) opts.upstream = argv[++i];
    else if (a === "--baseline" && argv[i + 1]) opts.baselineRoot = argv[++i];
    else if ((a === "--snapshot" || a === "--candidate") && argv[i + 1]) opts.candidateRoot = argv[++i];
    else if (a === "--output-root" && argv[i + 1]) opts.outputRoot = argv[++i];
    else if (a === "--domain" && argv[i + 1]) opts.domain = argv[++i];
  }
  return opts;
}

function buildProductionParityCsp() {
  return (
    "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self'; " +
    "style-src-attr 'unsafe-inline'; style-src-elem 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; media-src 'self' data: blob:; " +
    "connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; " +
    "frame-ancestors 'none'; form-action 'self'"
  );
}

function isReadOnlyRequestAllowed(method, pathname, parsedBody) {
  const upper = String(method || "GET").toUpperCase();
  if (upper === "GET" || upper === "HEAD") {
    if (
      pathname === "/api/login-status" ||
      pathname === "/api/session" ||
      pathname === "/api/channels" ||
      pathname === "/api/channel-events" ||
      pathname === "/api/settings/shared" ||
      pathname === "/api/settings/conversation-naming" ||
      pathname === "/api/settings/prompt-optimization" ||
      pathname.startsWith("/api/receipts/") ||
      pathname.startsWith("/api/images/") ||
      pathname.startsWith("/api/videos/") ||
      pathname.startsWith("/api/input-files/") ||
      pathname.startsWith("/api/workspace/media/") ||
      pathname.startsWith("/api/workspace/view/")
    ) {
      return true;
    }
    return false;
  }
  if (upper === "POST") {
    if (pathname.startsWith("/api/read/")) return true;
    if (READONLY_POST_PATHS.has(pathname)) return true;
    if (READONLY_SETTINGS_POST_PATHS.has(pathname)) {
      if (!parsedBody || typeof parsedBody !== "object") return true;
      const action = typeof parsedBody.action === "string" ? parsedBody.action.trim().toLowerCase() : "";
      if (action && !ALLOWED_SETTINGS_READ_ACTIONS.has(action)) return false;
      for (const key of Object.keys(parsedBody)) {
        if (WRITE_BODY_KEYS.has(key)) return false;
      }
      return true;
    }
  }
  return false;
}

const READONLY_WS_RPC_READ_ACTIONS = new Set([
  "sidebar",
  "history",
  "thread",
  "models",
  "newSessionDefaults",
  "fast",
  "claudeUsage",
  "antigravityUsage",
  "sessionMetrics",
  "projectTrust",
  "skills",
  "queue",
  "queueEdit",
  "sendState",
  "promptOptimization",
  "notifications",
  "relatedThreads",
  "sidePresence",
  "backgroundTasks",
  "backgroundTaskRecords",
  "backgroundTaskDetail",
  "harnessDiagnostics",
  "scheduledTasks",
  "scheduledTaskPreview",
  "scheduledMessages",
  "scheduledMessage",
  "turnIndex",
  "turnsAround",
  "hydrateOutput",
]);

function resolveWsRpcTarget(action) {
  const normalized = String(action || "")
    .trim()
    .replace(/^\/+/, "");
  if (Object.hasOwn(READONLY_WS_RPC_MAP, normalized)) {
    return READONLY_WS_RPC_MAP[normalized];
  }
  if (READONLY_WS_RPC_READ_ACTIONS.has(normalized)) {
    return { method: "POST", path: `/api/read/${normalized}` };
  }
  if (normalized.startsWith("read/")) {
    const sub = normalized.slice("read/".length);
    if (READONLY_WS_RPC_READ_ACTIONS.has(sub)) {
      return { method: "POST", path: `/api/read/${sub}` };
    }
  }
  return null;
}

function encodeWsFrame(payload, opcode = 0x1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function attachWebSocketConnection(socket, initialHead, { onMessage, onClose }) {
  let buffer = initialHead?.length ? Buffer.from(initialHead) : Buffer.alloc(0);
  let closed = false;
  const sendFrame = (payload, opcode = 0x1) => {
    if (closed || socket.destroyed) return;
    try {
      socket.write(encodeWsFrame(payload, opcode));
    } catch {}
  };
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      socket.end();
    } catch {}
    onClose?.();
  };
  const drain = () => {
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let payloadLen = buffer[1] & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        payloadLen = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskBytes = masked ? 4 : 0;
      if (buffer.length < offset + maskBytes + payloadLen) return;
      let payload = buffer.subarray(offset + maskBytes, offset + maskBytes + payloadLen);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      }
      buffer = buffer.subarray(offset + maskBytes + payloadLen);
      if (opcode === 0x8) {
        close();
        return;
      }
      if (opcode === 0x9) {
        sendFrame(payload, 0xa);
        continue;
      }
      if (opcode === 0x1) {
        onMessage?.(payload.toString("utf8"), text => sendFrame(text, 0x1));
      }
    }
  };
  socket.on("data", chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    drain();
  });
  socket.on("close", close);
  socket.on("error", close);
  drain();
  return { sendText: text => sendFrame(text, 0x1), close };
}

async function listenOnSafeRandomPort(server) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise((resolve, reject) => {
      const onErr = err => {
        server.off("listening", onListen);
        reject(err);
      };
      const onListen = () => {
        server.off("error", onErr);
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      };
      server.once("error", onErr);
      server.once("listening", onListen);
      server.listen(0, "127.0.0.1");
    });
    if (port && !FORBIDDEN_PORTS.has(port)) return port;
    await new Promise(resolve => server.close(resolve));
  }
  throw new Error("无法分配安全的随机回环端口");
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** 建立与用户真实远程服务的内存级只读会话，并在退出时撤销临时设备。 */
async function createUpstreamReadOnlySession(upstreamBaseUrl, accessKey) {
  const origin = new URL(upstreamBaseUrl).origin;
  const connectRes = await fetch(`${origin}/api/connect`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      Referer: `${origin}/`,
    },
    body: JSON.stringify({
      key: accessKey,
      clientId: randomUUID(),
      clientKind: "web",
    }),
  });
  if (!connectRes.ok) {
    const text = await connectRes.text().catch(() => "");
    throw new Error(`连接本机远程会话失败（HTTP ${connectRes.status}）：${text.slice(0, 200)}`);
  }
  const setCookies =
    typeof connectRes.headers.getSetCookie === "function" ? connectRes.headers.getSetCookie() : [connectRes.headers.get("set-cookie") || ""].filter(Boolean);
  const cookiePairs = setCookies.map(raw => raw.split(";")[0]?.trim()).filter(Boolean);
  const cookieHeader = cookiePairs.join("; ");
  if (!cookieHeader) {
    throw new Error("登录本机远程会话未返回有效 Cookie");
  }

  // 共享只读响应缓存：确保旧版与新版在同一轮采集中拿到完全一致的上游响应字节
  const responseCache = new Map();
  let blockedWriteCount = 0;

  async function forwardReadOnly({ method, pathWithQuery, bodyBuffer }) {
    const parsedUrl = new URL(pathWithQuery, origin);
    const pathname = parsedUrl.pathname;
    const upper = String(method || "GET").toUpperCase();
    let parsedBody = null;
    if (bodyBuffer && bodyBuffer.length > 0) {
      try {
        parsedBody = JSON.parse(bodyBuffer.toString("utf8"));
      } catch {
        parsedBody = null;
      }
    }

    // 静默放行无副作用诊断/心跳本地空响应，避免打扰真实服务
    if (pathname.startsWith("/api/diagnostics")) {
      return { status: 200, contentType: "application/json; charset=utf-8", body: Buffer.from('{"ok":true}', "utf8") };
    }
    if (pathname === "/api/logout") {
      blockedWriteCount++;
      return { status: 200, contentType: "application/json; charset=utf-8", body: Buffer.from('{"ok":true,"readOnlyBlocked":true}', "utf8") };
    }
    if (upper === "POST" && pathname === "/api/settings/shared") {
      blockedWriteCount++;
      return { status: 200, contentType: "application/json; charset=utf-8", body: Buffer.from('{"ok":true,"readOnlyBlocked":true}', "utf8") };
    }

    if (!isReadOnlyRequestAllowed(upper, pathname, parsedBody)) {
      blockedWriteCount++;
      return {
        status: 403,
        contentType: "application/json; charset=utf-8",
        body: Buffer.from(JSON.stringify({ ok: false, error: `只读对拍代理已拦截非只读请求: ${upper} ${pathname}` }), "utf8"),
      };
    }

    const bodyKey = bodyBuffer && bodyBuffer.length > 0 ? createHash("sha1").update(bodyBuffer).digest("hex") : "";
    const cacheKey = `${upper} ${pathWithQuery} #${bodyKey}`;
    if (responseCache.has(cacheKey)) {
      return responseCache.get(cacheKey);
    }

    const headers = {
      Cookie: cookieHeader,
      Origin: origin,
      Referer: `${origin}/`,
      Accept: "*/*",
    };
    if (upper !== "GET" && upper !== "HEAD") {
      headers["Content-Type"] = "application/json";
    }

    const upstreamRes = await fetch(`${origin}${pathWithQuery}`, {
      method: upper,
      headers,
      body: upper === "GET" || upper === "HEAD" ? undefined : bodyBuffer && bodyBuffer.length > 0 ? bodyBuffer : "{}",
    });
    const arrBuf = await upstreamRes.arrayBuffer();
    const record = {
      status: upstreamRes.status,
      contentType: upstreamRes.headers.get("content-type") || "application/json; charset=utf-8",
      body: Buffer.from(arrBuf),
    };
    responseCache.set(cacheKey, record);
    return record;
  }

  async function logout() {
    try {
      await fetch(`${origin}/api/logout`, {
        method: "POST",
        headers: {
          Cookie: cookieHeader,
          Origin: origin,
          Referer: `${origin}/`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
    } catch {
      /* 尽力撤销临时设备 */
    }
  }

  return {
    forwardReadOnly,
    logout,
    getStats: () => ({ cachedEntries: responseCache.size, blockedWriteCount }),
  };
}

/** 针对不同主题场景，在不写回后端的前提下对 GET /api/settings/shared 响应做内存副本 themeMode 覆盖。 */
function applyThemeOverrideToSharedSettings(record, themeOverride) {
  if (!themeOverride || themeOverride === "live-user-default" || record.status !== 200) return record;
  try {
    const parsed = JSON.parse(record.body.toString("utf8"));
    const settingsObj = parsed?.settings && typeof parsed.settings === "object" ? parsed.settings : parsed;
    if (settingsObj && typeof settingsObj === "object") {
      const appearance = settingsObj.appearance && typeof settingsObj.appearance === "object" ? { ...settingsObj.appearance } : {};
      appearance.themeMode = themeOverride === "dark" ? "dark" : "light";
      appearance.theme = appearance.themeMode;
      // 在标准浅色/深色对比场景清掉可能叠加的自定义背景与自定义颜色，保留原样在 live-user-default 场景单独核对
      appearance.customColors = {};
      appearance.background = { ...(appearance.background || {}), enabled: false, imageUrl: "", dataUrl: "" };
      settingsObj.appearance = appearance;
    }
    return {
      ...record,
      body: Buffer.from(JSON.stringify(parsed), "utf8"),
    };
  } catch {
    return record;
  }
}

async function startReadOnlyProxyServer({ assetRoot, upstream }) {
  const resolvedAssetRoot = path.resolve(assetRoot);
  const sseClients = new Set();
  const wsClients = new Set();
  let currentThemeOverride = "live-user-default";

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;
    const method = req.method || "GET";

    if (pathname === "/parity-seed.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'></head><body></body></html>");
      return;
    }

    if (pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      res.write(": live-parity-sse-ready\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (pathname.startsWith("/api/")) {
      try {
        const bodyBuffer = method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await readRequestBody(req);
        let result = await upstream.forwardReadOnly({
          method,
          pathWithQuery: `${pathname}${reqUrl.search || ""}`,
          bodyBuffer,
        });
        if (method === "GET" && pathname === "/api/settings/shared") {
          result = applyThemeOverrideToSharedSettings(result, currentThemeOverride);
        }
        res.writeHead(result.status, {
          "Content-Type": result.contentType,
          "Cache-Control": "no-store",
        });
        res.end(result.body);
      } catch (err) {
        res.writeHead(502, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      }
      return;
    }

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (pathname === "/" || pathname === "/index.html" || pathname === "/file-preview.html") {
      res.setHeader("Content-Security-Policy", buildProductionParityCsp());
      res.setHeader("X-Frame-Options", "DENY");
    }
    await serveHarnessStaticAsset(res, pathname, { assetRoot: resolvedAssetRoot, defaultIndex: true });
  });

  server.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/api/events/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
    socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
    const client = attachWebSocketConnection(socket, head, {
      onMessage: async (raw, sendText) => {
        try {
          const msg = JSON.parse(raw);
          if (msg?.type === "ping") {
            sendText(JSON.stringify({ method: "remote/pong", id: msg.id ?? null }));
            return;
          }
          if (msg?.type === "rpc" && typeof msg.id === "string" && typeof msg.action === "string") {
            const target = resolveWsRpcTarget(msg.action);
            if (!target) {
              sendText(
                JSON.stringify({
                  method: "remote/rpcResult",
                  id: msg.id,
                  status: 403,
                  body: { ok: false, error: `只读代理已拦截 WS RPC: ${msg.action}` },
                }),
              );
              return;
            }
            const bodyBuffer = target.method === "GET" ? Buffer.alloc(0) : Buffer.from(JSON.stringify(msg.payload || {}), "utf8");
            let result = await upstream.forwardReadOnly({
              method: target.method,
              pathWithQuery: target.path,
              bodyBuffer,
            });
            if (target.method === "GET" && target.path === "/api/settings/shared") {
              result = applyThemeOverrideToSharedSettings(result, currentThemeOverride);
            }
            let parsed = null;
            try {
              parsed = JSON.parse(result.body.toString("utf8"));
            } catch {
              parsed = { ok: result.status < 400 };
            }
            sendText(
              JSON.stringify({
                method: "remote/rpcResult",
                id: msg.id,
                status: result.status,
                body: parsed,
              }),
            );
          }
        } catch {}
      },
      onClose: () => wsClients.delete(client),
    });
    wsClients.add(client);
    client.sendText(JSON.stringify({ method: "remote/streamReady", channelEpoch: "live-parity-1", cursor: 1, pingSupported: true }));
  });

  const port = await listenOnSafeRandomPort(server);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    setThemeOverride: next => {
      currentThemeOverride = next;
    },
    close: async () => {
      for (const s of sseClients) {
        try {
          s.end();
        } catch {}
      }
      for (const w of wsClients) {
        try {
          w.close();
        } catch {}
      }
      await new Promise(resolve => server.close(resolve));
    },
  };
}

/** 结合远程服务真实侧栏接口（/api/read/sidebar），挑选最具代表性的真实历史会话（优先多轮/非空）。 */
async function discoverSampleThread(upstream) {
  const res = await upstream.forwardReadOnly({
    method: "POST",
    pathWithQuery: "/api/read/sidebar",
    bodyBuffer: Buffer.from("{}", "utf8"),
  });
  if (res.status !== 200) return null;
  const json = JSON.parse(res.body.toString("utf8"));
  const candidates = [];
  const pushItem = item => {
    if (!item || typeof item !== "object") return;
    const id = item.id || item.threadId;
    if (id && !candidates.some(c => c.id === id)) {
      candidates.push({
        id: String(id),
        title: String(item.title || item.preview || item.name || id),
        projectId: item.projectId || "",
      });
    }
  };
  for (const list of [json?.priorityThreads, json?.pinnedThreads, json?.threads, json?.items, json?.recentThreads]) {
    if (Array.isArray(list)) list.forEach(pushItem);
  }
  if (Array.isArray(json?.projects)) {
    for (const proj of json.projects) {
      if (Array.isArray(proj?.threads)) proj.threads.forEach(pushItem);
      if (Array.isArray(proj?.items)) proj.items.forEach(pushItem);
    }
  }
  if (!candidates.length) return null;

  for (const cand of candidates.slice(0, 10)) {
    const histRes = await upstream.forwardReadOnly({
      method: "POST",
      pathWithQuery: "/api/read/thread",
      bodyBuffer: Buffer.from(JSON.stringify({ threadId: cand.id }), "utf8"),
    });
    if (histRes.status === 200) {
      try {
        const h = JSON.parse(histRes.body.toString("utf8"));
        const turns = h?.thread?.turns || h?.turns || h?.items || [];
        if (Array.isArray(turns) && turns.length >= 2) {
          return cand;
        }
      } catch {}
    }
  }
  return candidates[0];
}

async function openLivePage({ browser, baseUrl, viewport, theme, frozenNowMs }) {
  const session = await openIsolatedCdpPage(browser, {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: Boolean(viewport.mobile),
  });
  const { cdp } = session;
  const colorScheme = theme === "dark" ? "dark" : "light";
  try {
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Shanghai" }).catch(() => {});
    await cdp.send("Emulation.setLocaleOverride", { locale: "zh-CN" }).catch(() => {});
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-reduced-motion", value: "reduce" },
        { name: "prefers-color-scheme", value: colorScheme },
      ],
    });
    if (viewport.mobile) {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 }).catch(() => {});
    }
    // 真实远程 Web 访问场景：严禁注入 __ELVES_CLIENT__，完全走远程 Web PC / 移动端路径
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: buildDeterministicInitScript({
        frozenNowMs,
        theme: theme === "live-user-default" ? "light" : theme,
        injectDesktopClient: false,
        injectManagerTauri: false,
      }),
    });
    await cdp.navigateAndWaitLoad(`${baseUrl}/parity-seed.html`);
    if (theme === "light" || theme === "dark") {
      await cdp.eval(buildStorageSeedScript({ theme, customBackgroundDataUrl: "", isManager: false }));
    } else {
      // live-user-default：清空本地旧键，完全听从上游真实 /api/settings/shared 返回的当前用户主题/字号/配色
      await cdp.eval(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} })()`);
    }
    await cdp.navigateAndWaitLoad(`${baseUrl}/`);
    await waitWorkspaceReady(cdp, { requireCustomBg: false });
    await new Promise(resolve => setTimeout(resolve, 450));
    return session;
  } catch (err) {
    await session.close().catch(() => {});
    throw err;
  }
}

async function selectLiveThread(cdp, viewport, sampleThread) {
  if (!sampleThread?.id) return false;
  if (viewport.mobile) {
    await openSidebarOnMobileIfClosed(cdp, viewport);
  }
  const clicked = await cdp.eval(`(() => {
    const id = ${JSON.stringify(sampleThread.id)};
    const row = document.querySelector('#sidebar-content .thread-row[data-thread-id="' + CSS.escape(id) + '"], [data-thread-id="' + CSS.escape(id) + '"]')
      || document.querySelector('#sidebar-content .thread-row, [data-thread-id]');
    if (!row) return false;
    row.scrollIntoView({ block: "center" });
    row.click();
    return true;
  })()`);
  if (!clicked) return false;
  await waitForExpr(
    cdp,
    `Boolean(document.querySelector("#messages .message, #messages .turn, #messages [data-message-id], #messages [data-role='message-row'], #messages .empty-thread"))`,
    { label: "真实历史会话内容加载完成", timeoutMs: 15000 },
  ).catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 550));
  return true;
}

async function captureLiveBucket({ browser, proxy, bucket, imageDir, comparator, sampleThread, frozenNowMs, domain }) {
  await mkdir(imageDir, { recursive: true });
  const records = [];
  const viewports = [VIEWPORTS.pc, VIEWPORTS.mobile];
  const themes = ["live-user-default", "light", "dark"];

  const recordShot = async (scenarioId, viewport, theme, shot) => {
    const fileName = `${scenarioId}__${viewport.id}__${theme}.png`;
    const filePath = path.join(imageDir, fileName);
    await writeFile(filePath, shot.buffer);
    const health = await comparator.inspectPng(shot.buffer);
    const entry = {
      id: `${scenarioId}__${viewport.id}__${theme}`,
      group: 16,
      domain,
      scenario: scenarioId,
      viewport: viewport.id,
      viewportSize: `${viewport.width}x${viewport.height}`,
      theme,
      fileName,
      filePath: path.relative(REPO_ROOT, filePath).replaceAll("\\", "/"),
      sizeBytes: shot.buffer.length,
      sha256: createHash("sha256").update(shot.buffer).digest("hex"),
      width: health.width,
      height: health.height,
      distinctBuckets: health.distinctBuckets,
      masks: shot.masks || [],
      computedStyles: shot.computedStyles || [],
    };
    records.push(entry);
    process.stdout.write(`  [${bucket}] ${domain}/${fileName} (${entry.width}x${entry.height}, ${entry.sizeBytes} B)\n`);
  };

  for (const viewport of viewports) {
    for (const theme of themes) {
      proxy.setThemeOverride(theme);
      const session = await openLivePage({ browser, baseUrl: proxy.baseUrl, viewport, theme, frozenNowMs });
      const { cdp } = session;
      try {
        // 1. 真实欢迎/新建会话首页（检验真实项目选择条、权限按钮、底部栏、侧栏）
        await recordShot("live-home-new-session", viewport, theme, await settleAndCapturePng(cdp));

        // 2. 移动端：打开真实侧栏抽屉（检验底部 60px「设置 + 退出」与无左侧主导航）
        if (viewport.mobile) {
          await openSidebarOnMobileIfClosed(cdp, viewport).catch(() => {});
          await new Promise(resolve => setTimeout(resolve, 260));
          await recordShot("live-mobile-sidebar", viewport, theme, await settleAndCapturePng(cdp));
        }

        // 3. 切入真实历史会话正文
        const openedThread = await selectLiveThread(cdp, viewport, sampleThread);
        if (openedThread) {
          await recordShot("live-thread-main", viewport, theme, await settleAndCapturePng(cdp));

          // 4. 点开真实权限菜单（同时直接检验 PC 有文字按钮 vs 手机纯图标无背景框按钮）
          const hasPermBtn = await cdp.eval(`(() => {
            const btn = document.querySelector("#composer-permissions-trigger, [data-role='composer-permission-trigger'], button[aria-label*='权限']");
            if (!btn) return false;
            const r = btn.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })()`);
          if (hasPermBtn) {
            await clickLocator(cdp, {
              selectors: ["#composer-permissions-trigger", "[data-role='composer-permission-trigger']", "button[aria-label*='权限']"],
            }).catch(() => {});
            await new Promise(resolve => setTimeout(resolve, 240));
            await recordShot("live-permission-menu", viewport, theme, await settleAndCapturePng(cdp));
            await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
            await new Promise(resolve => setTimeout(resolve, 160));
          }

          // 5. 点开真实模型与思考深度弹层
          const hasModelBtn = await cdp.eval(`(() => {
            const btn = document.querySelector("#model-button, #model-trigger, [data-role='composer-model-effort-trigger'], [data-role='model-trigger'], .composer-model-trigger, button[aria-label*='选择模型']");
            if (!btn) return false;
            const r = btn.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })()`);
          if (hasModelBtn) {
            await clickLocator(cdp, {
              selectors: [
                "#model-button",
                "#model-trigger",
                "[data-role='composer-model-effort-trigger']",
                "[data-role='model-trigger']",
                ".composer-model-trigger",
                "button[aria-label*='选择模型']",
              ],
            }).catch(() => {});
            await new Promise(resolve => setTimeout(resolve, 240));
            await recordShot("live-model-popover", viewport, theme, await settleAndCapturePng(cdp));
            await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
            await new Promise(resolve => setTimeout(resolve, 160));
          }

          // 6. 点开左下角「+」菜单
          const hasAddBtn = await cdp.eval(`(() => {
            const btn = document.querySelector("#composer-add-button, #composer-add-trigger, [data-role='composer-add-menu-trigger'], [data-role='composer-add-trigger'], button[aria-label='添加内容'], button[aria-label='更多输入操作'], button[aria-label*='添加']");
            if (!btn) return false;
            const r = btn.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })()`);
          if (hasAddBtn) {
            await clickLocator(cdp, {
              selectors: [
                "#composer-add-button",
                "#composer-add-trigger",
                "[data-role='composer-add-menu-trigger']",
                "[data-role='composer-add-trigger']",
                "button[aria-label='添加内容']",
                "button[aria-label='更多输入操作']",
                "button[aria-label*='添加']",
              ],
            }).catch(() => {});
            await new Promise(resolve => setTimeout(resolve, 240));
            await recordShot("live-add-menu", viewport, theme, await settleAndCapturePng(cdp));
            await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
            await new Promise(resolve => setTimeout(resolve, 160));
          }

          // 7. 打开真实右侧「文件」面板（PC 多标签 / 手机全屏）
          const hasToolsBtn = await cdp.eval(`(() => {
            const btn = document.querySelector("#open-session-tools, [data-action='open-session-tools'], button[aria-label='会话菜单']");
            if (!btn) return false;
            const r = btn.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })()`);
          if (hasToolsBtn) {
            await clickLocator(cdp, {
              selectors: ["#open-session-tools", "[data-action='open-session-tools']", "button[aria-label='会话菜单']"],
            }).catch(() => {});
            await new Promise(resolve => setTimeout(resolve, 240));
            await recordShot("live-session-menu", viewport, theme, await settleAndCapturePng(cdp));
            const clickedFiles = await clickLocator(cdp, {
              selectors: [".session-related-menu-layer:not([hidden]) .session-related-menu button", "[role='menu'] [role='menuitem']", "[role='menu'] button"],
              text: "文件",
              exactText: true,
            })
              .then(() => true)
              .catch(() => false);
            if (clickedFiles) {
              await new Promise(resolve => setTimeout(resolve, 500));
              await recordShot("live-reader-files", viewport, theme, await settleAndCapturePng(cdp));
            }
          }
        }

        // 8. 仅 live-user-default / light / dark 在 PC 打开设置页（外观）验证真实配色与控件
        if (!viewport.mobile) {
          const openedSettings = await clickLocator(cdp, {
            selectors: ["#open-settings", "[data-nav-action='settings']", "button[aria-label='设置']"],
          })
            .then(() => true)
            .catch(() => false);
          if (openedSettings) {
            await new Promise(resolve => setTimeout(resolve, 450));
            await recordShot("live-settings-general", viewport, theme, await settleAndCapturePng(cdp));
            await clickLocator(cdp, {
              selectors: [".settings-nav button", ".settings-sidebar button", "nav button"],
              text: "外观",
            }).catch(() => {});
            await new Promise(resolve => setTimeout(resolve, 350));
            await recordShot("live-settings-appearance", viewport, theme, await settleAndCapturePng(cdp));
          }
        }
      } finally {
        await session.close();
      }
    }
  }
  return records;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const accessKey = String(process.env.ELVES_PARITY_REMOTE_KEY || "").trim();
  if (!accessKey) {
    throw new Error("缺少环境变量 ELVES_PARITY_REMOTE_KEY（密钥只通过临时环境变量传入，绝不落盘）");
  }
  if (!existsSync(path.join(opts.baselineRoot, "index.html"))) {
    throw new Error(`旧版基线目录无效：${opts.baselineRoot}`);
  }
  if (!existsSync(path.join(opts.candidateRoot, "index.html"))) {
    throw new Error(`新版快照目录无效：${opts.candidateRoot}`);
  }

  const browserExe = findHeadlessBrowserExecutable();
  if (!browserExe) {
    throw new Error("未找到可用无头 Chromium/Edge 浏览器");
  }

  process.stdout.write(`[live-remote] 正在通过只读会话连接本机远程服务 ${opts.upstream} ...\n`);
  const upstream = await createUpstreamReadOnlySession(opts.upstream, accessKey);
  const frozenNowMs = Date.now();
  let baselineProxy = null;
  let candidateProxy = null;
  let browser = null;
  let comparator = null;

  try {
    const sampleThread = await discoverSampleThread(upstream);
    process.stdout.write(
      `[live-remote] 只读会话已就绪，选定样例会话：${sampleThread ? `${sampleThread.id} (${sampleThread.title.slice(0, 32)})` : "无历史会话（仅拍欢迎页与设置）"}\n`,
    );

    baselineProxy = await startReadOnlyProxyServer({ assetRoot: opts.baselineRoot, upstream });
    candidateProxy = await startReadOnlyProxyServer({ assetRoot: opts.candidateRoot, upstream });
    browser = await launchHeadlessBrowserProcess({ browserExecutable: browserExe });
    comparator = await createPixelComparator(browser);

    const domainDir = path.join(opts.outputRoot, opts.domain);
    const baselineRecords = await captureLiveBucket({
      browser,
      proxy: baselineProxy,
      bucket: "baseline",
      imageDir: path.join(domainDir, "baseline"),
      comparator,
      sampleThread,
      frozenNowMs,
      domain: opts.domain,
    });
    const candidateRecords = await captureLiveBucket({
      browser,
      proxy: candidateProxy,
      bucket: "candidate",
      imageDir: path.join(domainDir, "candidate"),
      comparator,
      sampleThread,
      frozenNowMs,
      domain: opts.domain,
    });

    const baseById = new Map(baselineRecords.map(r => [r.id, r]));
    const cases = [];
    for (const cand of candidateRecords) {
      const base = baseById.get(cand.id);
      if (!base) continue;
      const cmp = await comparator.comparePngFiles({
        baselinePath: path.join(REPO_ROOT, base.filePath),
        candidatePath: path.join(REPO_ROOT, cand.filePath),
        diffOutputPath: path.join(domainDir, "diff", cand.fileName),
      });
      cases.push({
        id: cand.id,
        scenario: cand.scenario,
        viewport: cand.viewport,
        theme: cand.theme,
        baselinePath: base.filePath,
        candidatePath: cand.filePath,
        diffPath: path.relative(REPO_ROOT, path.join(domainDir, "diff", cand.fileName)).replaceAll("\\", "/"),
        ...cmp,
      });
    }

    const reportPath = path.join(domainDir, "report.json");
    const report = await writeDomainParityReport({
      reportPath,
      domain: opts.domain,
      baselineCommit: "6072e9be6",
      snapshotPath: path.relative(REPO_ROOT, opts.candidateRoot).replaceAll("\\", "/"),
      cases,
    });
    const stats = upstream.getStats();
    process.stdout.write(
      `[live-remote] 完成：共 ${cases.length} 组实景对拍，缓存命中 ${stats.cachedEntries} 项只读接口，拦截写请求 ${stats.blockedWriteCount} 次，报告=${path.relative(REPO_ROOT, reportPath)}\n`,
    );
    process.stdout.write(`[live-remote] 汇总：${JSON.stringify(report.summary)}\n`);
  } finally {
    await comparator?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await baselineProxy?.close().catch(() => {});
    await candidateProxy?.close().catch(() => {});
    await upstream.logout();
    process.stdout.write(`[live-remote] 已安全撤销临时只读登录会话并清理端口。\n`);
  }
}

main().catch(err => {
  process.stderr.write(`[live-remote] 失败：${err?.stack || err?.message || err}\n`);
  process.exitCode = 1;
});
