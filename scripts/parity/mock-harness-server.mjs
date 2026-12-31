/**
 * 视觉对拍统一模拟后端（HTTP + WebSocket + SSE）与静态服务装配器。
 *
 * 约束：
 * 1. 静态资源一律经 `scripts/harness-browser-static-server.mjs` 的 `serveHarnessStaticAsset` 下发；
 * 2. 一律使用动态随机回环端口（严禁占用 45221～45223，严禁连接正式 Elves/代理服务）；
 * 3. 主文档响应头对齐 `crates/elves-assets/src/lib.rs` 严格 CSP（本机桌面模式补充 `frame-src` 供隔离源 HTML 预览）；
 * 4. 完整支持 6072e9be6 旧版与新版工作区共用的全部只读、设置、工作区、远程会话与定时任务接口。
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { serveHarnessStaticAsset } from "../harness-browser-static-server.mjs";
import {
  FROZEN_NOW_MS,
  LONG_MODELS,
  PARITY_ACCESS_KEY,
  PARITY_COMMAND_APPROVAL_REQUEST,
  PARITY_ENVIRONMENTS,
  PARITY_HEX_REV_CHANGE,
  PARITY_HEX_REV_CHANGES,
  PARITY_HEX_REV_FILE,
  PARITY_HEX_REV_FILES,
  PARITY_INSTANCES,
  PARITY_MESSAGE_IMAGE_PNG_BUFFER,
  PARITY_QUESTION_REQUEST,
  PARITY_QUEUED_MESSAGES,
  PARITY_SESSION_TYPES,
  PARITY_WORKSPACE_DIFF_TEXT,
  SHORT_MODELS,
  WORKSPACE_ROOT_ALPHA,
  WORKSPACE_ROOT_BETA,
  buildHistoryFixture,
  buildInstructionsRecord,
  buildInstanceSettingsRecord,
  buildMcpSnapshot,
  buildPermissionsRecord,
  buildRemoteAccessPreset,
  buildSharedSettingsFixture,
  buildSkillsSnapshot,
  buildStreamingMarkdownByPhase,
  buildThreadsFixture,
  buildWorkspaceFilesFixture,
} from "./fixtures/parity-fixtures.mjs";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const FORBIDDEN_PORTS = new Set([45221, 45222, 45223]);
const PREVIEW_LEASE_HOST = `elves-preview-${"a".repeat(40)}.localhost`;

function buildProductionParityCsp(port, { desktop = true } = {}) {
  // 与 crates/elves-assets/src/lib.rs（2026-12-16 经 D8 确认选择选项 A）保持同步：
  // 保留 style-src 'self' 与 script-src 'self'，仅放开 style-src-attr / style-src-elem 'unsafe-inline' 供 @pierre/diffs@1.7.3 零补丁运行。
  const base =
    "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self'; " +
    "style-src-attr 'unsafe-inline'; style-src-elem 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; media-src 'self' data: blob:; " +
    "connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; " +
    "frame-ancestors 'none'; form-action 'self'";
  if (!desktop) return base;
  return `${base}; frame-src 'self' http://*.localhost:${port}`;
}

export function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf), "utf8");
  const len = payload.length;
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
  return Buffer.concat([header, payload]);
}

export function attachWebSocketConnection(socket, head, { onMessage, onClose }) {
  let buffer = Buffer.isBuffer(head) && head.length ? Buffer.from(head) : Buffer.alloc(0);
  const sendText = text => {
    if (!socket.destroyed) socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8")));
  };
  socket.on("data", chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const first = buffer[0];
      const second = buffer[1];
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLen = second & 0x7f;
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
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) return;
      const maskKey = masked ? buffer.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const data = Buffer.from(buffer.subarray(offset, offset + payloadLen));
      buffer = buffer.subarray(offset + payloadLen);
      if (maskKey) {
        for (let i = 0; i < data.length; i++) data[i] ^= maskKey[i % 4];
      }
      if (opcode === 0x8) {
        try {
          socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
        } catch {}
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        socket.write(encodeWsFrame(0x0a, data));
        continue;
      }
      if (opcode === 0x1) onMessage?.(data.toString("utf8"), sendText);
    }
  });
  socket.on("close", () => onClose?.());
  socket.on("error", () => onClose?.());
  return { sendText, close: () => socket.destroy() };
}

const CONNECT_CLIENT_ID_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 对齐 crates/elves-harness/src/http_api.rs::connect 的 clientId 校验契约，非合法 UUID 返回 400 载荷。 */
export function validateMockConnectClientId(body) {
  if (!body || body.clientId === undefined || body.clientId === null) return null;
  if (typeof body.clientId !== "string") {
    return { status: 400, payload: { ok: false, message: "客户端标识格式无效", notSent: true } };
  }
  if (body.clientId.length > 0 && !CONNECT_CLIENT_ID_UUID_PATTERN.test(body.clientId)) {
    return { status: 400, payload: { ok: false, message: "客户端标识无效，请刷新页面后重试", notSent: true } };
  }
  return null;
}

export function readJsonBody(req) {
  return new Promise(resolve => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", chunk => {
      raw += chunk;
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

async function listenOnSafeRandomPort(server) {
  for (let attempt = 0; attempt < 16; attempt++) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const { port } = server.address();
    if (!FORBIDDEN_PORTS.has(port)) return port;
    await new Promise(resolve => server.close(resolve));
  }
  throw new Error("无法分配避开 45221～45223 的随机回环端口");
}

function createInitialState() {
  return {
    transportMode: "desktop", // "desktop" | "remote"
    authenticated: true,
    readOnly: false,
    modelCatalogMode: "short", // "short" (<9) | "long" (>=9)
    remoteAccessPreset: "disabled", // "disabled" | "enabled-frp" | "enabled-zrok" | "readonly" | "error"
    approvalMode: "qa", // "qa" | "command" | "multi" | "none"
    streamPhase: "end", // "start" | "mid" | "end"
    settingsModes: {
      types: "normal",
      permissions: "normal",
      instructions: "normal",
      mcp: "normal",
      skills: "normal",
      hooks: "normal",
    },
    threads: buildThreadsFixture(),
    historyByThread: buildHistoryFixture(),
    queuesByThread: {},
    workspaceFiles: buildWorkspaceFilesFixture(),
    workspaceChanges: null,
    workspaceDiffs: null,
    sharedSettings: buildSharedSettingsFixture(),
    apiLog: [],
  };
}

function resolveWsRpcPath(action) {
  const clean = String(action || "").trim();
  if (clean.startsWith("settings/")) return `/api/${clean}`;
  if (clean.startsWith("workspace/")) return `/api/${clean}`;
  return `/api/read/${clean}`;
}

export async function startMockHarnessServer({ assetRoot, extraRouteHandler = null, injectScriptSrc = "" } = {}) {
  if (!assetRoot) {
    throw new Error("startMockHarnessServer 必须显式传入 assetRoot");
  }
  const resolvedAssetRoot = path.resolve(assetRoot);
  const wsClients = new Set();
  const sseClients = new Set();
  const heldResponses = new Set();
  let actionHandler = null;
  let state = createInitialState();
  let port = 0;

  const pushEvent = event => {
    const json = JSON.stringify(event);
    for (const client of wsClients) client.sendText(json);
    for (const res of sseClients) {
      if (!res.writableEnded) {
        res.write(`data: ${json}\n\n`);
      }
    }
  };

  const releasePendingLoading = () => {
    for (const release of heldResponses) {
      try {
        release();
      } catch {}
    }
    heldResponses.clear();
  };

  const resetState = (patch = {}) => {
    releasePendingLoading();
    state = createInitialState();
    Object.assign(state, patch);
    if (patch.settingsModes) {
      state.settingsModes = { ...createInitialState().settingsModes, ...patch.settingsModes };
    }
  };

  const setState = patch => {
    if (patch.settingsModes) {
      state.settingsModes = { ...state.settingsModes, ...patch.settingsModes };
    }
    const { settingsModes: _ignored, ...rest } = patch;
    Object.assign(state, rest);
  };

  const resolveRequestsForThread = tid => {
    if (tid !== "th-approvals") return [];
    if (state.approvalMode === "none") return [];
    if (state.approvalMode === "command") return [PARITY_COMMAND_APPROVAL_REQUEST];
    if (state.approvalMode === "multi") return [PARITY_QUESTION_REQUEST, PARITY_COMMAND_APPROVAL_REQUEST];
    return [PARITY_QUESTION_REQUEST];
  };

  const resolveQueueForThread = tid => {
    const custom = state.queuesByThread?.[tid];
    if (custom && typeof custom === "object") {
      const queuedMessages = Array.isArray(custom.queuedMessages) ? custom.queuedMessages : [];
      const queuedEdits = Array.isArray(custom.queuedEdits) ? custom.queuedEdits : [];
      return {
        queuedMessages,
        queuedEdits,
        queueEpoch: typeof custom.queueEpoch === "string" && custom.queueEpoch ? custom.queueEpoch : "parity-q-1",
        queueRevision: Number.isFinite(Number(custom.queueRevision)) ? Number(custom.queueRevision) : queuedMessages.length,
        ...(custom.queuePaused === true ? { queuePaused: true } : {}),
      };
    }
    const queuedMessages = tid === "th-queued" ? PARITY_QUEUED_MESSAGES : [];
    return {
      queuedMessages,
      queuedEdits: [],
      queueEpoch: "parity-q-1",
      queueRevision: queuedMessages.length,
    };
  };

  const resolveHistoryForThread = tid => {
    if (tid === "th-error") {
      return { status: 500, data: { ok: false, message: "无法从本机会话存储读取历史记录（模拟故障）。" } };
    }
    if (tid === "th-stream-code") {
      const running = state.streamPhase !== "end";
      return {
        status: 200,
        data: {
          threadId: tid,
          data: [
            {
              id: "turn-stream-1",
              status: running ? "inProgress" : "completed",
              items: [
                {
                  id: "msg-u-stream-1",
                  type: "userMessage",
                  text: "请输出完整的 DeterministicStreamAssembler TypeScript 实现，用于测试流式长代码块渲染。",
                },
                {
                  id: "msg-a-stream-1",
                  type: "agentMessage",
                  status: running ? "inProgress" : "completed",
                  text: buildStreamingMarkdownByPhase(state.streamPhase),
                },
              ],
            },
          ],
          nextCursor: null,
          totalTurns: 1,
        },
      };
    }
    const turns = state.historyByThread[tid] || [];
    // 对齐真实 Harness 后端（turn_store.rs ORDER BY turn_seq DESC）：/api/read/history 返回最新轮次在前的倒序数组，由新旧前端统一 reverse 还原时间正序。
    return { status: 200, data: { threadId: tid, data: [...turns].reverse(), nextCursor: null, totalTurns: turns.length } };
  };

  const handleApiPayload = async (pathname, body = {}) => {
    if (typeof state.readOverrideHandler === "function" && pathname.startsWith("/api/read/")) {
      const overridden = await state.readOverrideHandler(pathname.slice("/api/read/".length), body);
      if (overridden) return overridden;
    }
    if (pathname === "/api/channels") {
      return { status: 200, data: { version: 1, channels: [] } };
    }
    if (pathname === "/api/read/sidebar") {
      const alphaThreads = ["th-conv-rich", "th-stream-code", "th-tools", "th-approvals", "th-queued", "th-empty", "th-error"]
        .map(id => {
          const base = state.threads[id];
          if (!base) return null;
          if (id === "th-stream-code") {
            return { ...base, status: state.streamPhase === "end" ? { type: "idle" } : { type: "active", activeFlags: [] } };
          }
          return base;
        })
        .filter(Boolean);
      const betaThreads = [state.threads["th-beta-1"]].filter(Boolean);
      const allThreads = [...alphaThreads, ...betaThreads];
      return {
        status: 200,
        data: {
          preferences: {
            mode: "project",
            chats: "updated_at",
            projects: "manual",
            pinned: "manual",
          },
          projects: [
            { id: "proj-alpha", name: "Elves Alpha", path: WORKSPACE_ROOT_ALPHA, cwd: WORKSPACE_ROOT_ALPHA, threads: alphaThreads },
            { id: "proj-beta", name: "Elves Beta", path: WORKSPACE_ROOT_BETA, cwd: WORKSPACE_ROOT_BETA, threads: betaThreads },
          ],
          recent: allThreads,
          threads: allThreads,
          pinnedThreads: [state.threads["th-conv-rich"]].filter(Boolean),
          hasMore: false,
          nextCursor: null,
        },
      };
    }
    if (pathname === "/api/read/models") {
      const list = state.modelCatalogMode === "long" ? LONG_MODELS : SHORT_MODELS;
      return {
        status: 200,
        data: {
          data: list,
          defaultModel: "gpt-5.4",
          defaultReasoningEffort: "medium",
          ultraReasoningEnabled: true,
          fastModeAvailability: { available: true, reason: "" },
          catalogComplete: true,
        },
      };
    }
    if (pathname === "/api/read/thread") {
      const requestedId = typeof body.threadId === "string" ? body.threadId.trim() : "";
      const tid = requestedId || "th-conv-rich";
      const raw = requestedId ? state.threads[tid] : state.threads[tid] || Object.values(state.threads)[0];
      if (!raw) {
        return { status: 404, data: { ok: false, message: "会话不存在或已删除" } };
      }
      const threadStatus = tid === "th-stream-code" ? (state.streamPhase === "end" ? { type: "idle" } : { type: "active", activeFlags: [] }) : raw.status;
      const requests = resolveRequestsForThread(tid);
      const queue = resolveQueueForThread(tid);
      return {
        status: 200,
        data: {
          thread: {
            ...raw,
            tokenUsage: { last: { totalTokens: 18420 }, modelContextWindow: 200000 },
            status: threadStatus,
            requests,
            requestsEpoch: "parity-req-1",
            requestsRevision: requests.length,
            ...queue,
          },
        },
      };
    }
    if (pathname === "/api/read/history") {
      return resolveHistoryForThread(String(body.threadId || "th-conv-rich"));
    }
    if (pathname === "/api/read/queue") {
      const tid = String(body.threadId || "");
      return {
        status: 200,
        data: resolveQueueForThread(tid),
      };
    }
    if (pathname === "/api/read/relatedThreads") {
      const tid = String(body.threadId || "th-conv-rich");
      const custom = state.relatedThreadsByThread?.[tid];
      return {
        status: 200,
        data: {
          ok: true,
          threadId: tid,
          subagents: Array.isArray(custom?.subagents) ? custom.subagents : [],
          completedSubagents: Array.isArray(custom?.completedSubagents) ? custom.completedSubagents : [],
          completedSubagentCount:
            typeof custom?.completedSubagentCount === "number"
              ? custom.completedSubagentCount
              : Array.isArray(custom?.completedSubagents)
                ? custom.completedSubagents.length
                : 0,
          sideThreads: Array.isArray(custom?.sideThreads) ? custom.sideThreads : [],
          subagentsComplete: custom?.subagentsComplete ?? true,
          sideThreadsComplete: custom?.sideThreadsComplete ?? true,
        },
      };
    }
    if (pathname === "/api/read/backgroundTasks" || pathname === "/api/read/backgroundTaskRecords") {
      return { status: 200, data: { tasks: [], records: [] } };
    }
    if (pathname === "/api/read/skills") {
      return {
        status: 200,
        data: {
          data: [
            { name: "root-cause-analysis", description: "根因分析与定位工作流", path: "C:\\Users\\dev\\.agents\\skills\\root-cause-analysis\\SKILL.md" },
            {
              name: "figma-page-design-qa-fix",
              description: "视觉还原与设计稿比对",
              path: "C:\\Users\\dev\\.agents\\skills\\figma-page-design-qa-fix\\SKILL.md",
            },
          ],
          catalogComplete: true,
        },
      };
    }
    if (pathname === "/api/read/sessionMetrics") {
      return { status: 200, data: { ok: true, threadId: body.threadId, metrics: null } };
    }
    if (pathname === "/api/read/claudeUsage") {
      return { status: 200, data: { ok: true, available: false } };
    }
    if (pathname === "/api/read/fast") {
      return { status: 200, data: { ok: true, enabled: false, available: true } };
    }
    if (pathname === "/api/read/newSessionDefaults") {
      return {
        status: 200,
        data: {
          ok: true,
          instanceId: "codex:local",
          model: "gpt-5.4",
          reasoningEffort: "medium",
          permissionMode: "configured",
          permissionModes: ["configured", "auto", "guardian-approvals", "full-access"],
        },
      };
    }
    if (pathname === "/api/read/scheduledMessages" || pathname === "/api/read/notifications") {
      return { status: 200, data: { ok: true, items: [], messages: [] } };
    }
    if (pathname === "/api/settings/shared") {
      if (body && typeof body === "object" && body.patch && typeof body.patch === "object") {
        if (state.settingsModes?.sharedSettings === "error") {
          return { status: 500, data: { ok: false, message: "模拟故障：保存设置失败。" } };
        }
        const snap = state.sharedSettings?.snapshot;
        if (snap && snap.settings && typeof snap.settings === "object") {
          Object.assign(snap.settings, body.patch);
          snap.revision = Number(snap.revision || 0) + 1;
        }
      }
      return { status: 200, data: state.sharedSettings };
    }
    if (pathname === "/api/settings/environments") {
      return {
        status: 200,
        data: {
          ok: true,
          types: PARITY_SESSION_TYPES,
          environments: PARITY_ENVIRONMENTS,
          instances: PARITY_INSTANCES,
        },
      };
    }
    if (pathname === "/api/settings/conversation-naming") {
      return {
        status: 200,
        data: {
          ok: true,
          defaults: {
            enabled: true,
            instanceId: "codex:local",
            model: "gpt-5.4-mini",
            systemPrompt: "请根据用户首条核心任务生成简洁中文标题，不超过 24 字。",
            maxTitleChars: 36,
            refreshEnabled: true,
          },
          status: { ready: true },
        },
      };
    }
    if (pathname === "/api/settings/instance") {
      const sec = body.section === "hooks" ? "hooks" : "general";
      const modeKey = sec === "hooks" ? "hooks" : "types";
      const mode = state.settingsModes[modeKey] || "normal";
      if (mode === "loading") return { hold: true };
      if (mode === "error") {
        return { status: 500, data: { ok: false, message: `读取${sec === "hooks" ? "钩子" : "会话实例"}设置失败（模拟故障）。` } };
      }
      return {
        status: 200,
        data: buildInstanceSettingsRecord(String(body.instanceId || "codex:local"), sec, { empty: mode === "empty" }),
      };
    }
    if (pathname === "/api/settings/permissions") {
      const mode = state.settingsModes.permissions || "normal";
      if (mode === "loading") return { hold: true };
      if (mode === "error") {
        return { status: 500, data: { ok: false, message: "读取实例权限配置失败（模拟故障）。" } };
      }
      return { status: 200, data: buildPermissionsRecord(String(body.instanceId || "codex:local")) };
    }
    if (pathname === "/api/settings/instructions") {
      const mode = state.settingsModes.instructions || "normal";
      if (mode === "loading") return { hold: true };
      if (mode === "error") {
        return { status: 500, data: { ok: false, message: "读取自定义指令文件失败（模拟故障）。" } };
      }
      return {
        status: 200,
        data: buildInstructionsRecord(String(body.instanceId || "codex:local"), { empty: mode === "empty" }),
      };
    }
    if (pathname === "/api/settings/mcp") {
      const mode = state.settingsModes.mcp || "normal";
      if (mode === "loading") return { hold: true };
      if (mode === "error") {
        return { status: 500, data: { ok: false, message: "读取统一 MCP 注册表失败（模拟故障）。" } };
      }
      return { status: 200, data: buildMcpSnapshot({ empty: mode === "empty" }) };
    }
    if (pathname === "/api/settings/skills") {
      const mode = state.settingsModes.skills || "normal";
      if (mode === "loading") return { hold: true };
      if (mode === "error") {
        return { status: 500, data: { ok: false, message: "读取统一 Skills 目录失败（模拟故障）。" } };
      }
      return { status: 200, data: buildSkillsSnapshot({ empty: mode === "empty" }) };
    }
    if (pathname === "/api/settings/prompt-optimization") {
      return { status: 200, data: { ok: true, enabled: false } };
    }
    if (pathname === "/api/workspace/files") {
      const reqPath = String(body.path || "");
      const files =
        reqPath === "src"
          ? [{ name: "app.ts", path: "src/app.ts", kind: "file", size: 428 }]
          : [
              { name: "src", path: "src", kind: "directory", size: 0 },
              { name: "README.md", path: "README.md", kind: "file", size: state.workspaceFiles["README.md"].length },
              { name: "demo.html", path: "demo.html", kind: "file", size: state.workspaceFiles["demo.html"].length },
            ];
      return {
        status: 200,
        data: {
          ok: true,
          root: WORKSPACE_ROOT_ALPHA,
          revision: PARITY_HEX_REV_FILES,
          path: reqPath,
          truncated: false,
          git: { branch: "main", dirty: true },
          files,
        },
      };
    }
    if (pathname === "/api/workspace/file" || pathname === "/api/workspace/preview") {
      const targetPath = String(body.path || "README.md").replace(/^\/+/, "");
      const text = state.workspaceFiles[targetPath] ?? state.workspaceFiles["README.md"];
      return {
        status: 200,
        data: {
          ok: true,
          root: WORKSPACE_ROOT_ALPHA,
          revision: PARITY_HEX_REV_FILE,
          fileVersion: PARITY_HEX_REV_FILE,
          path: targetPath,
          kind: "text",
          truncated: false,
          text,
          size: Buffer.byteLength(text, "utf8"),
          git: { branch: "main", dirty: true },
        },
      };
    }
    if (pathname === "/api/workspace/changes") {
      const custom = state.workspaceChanges;
      const baseData = {
        ok: true,
        root: WORKSPACE_ROOT_ALPHA,
        revision: PARITY_HEX_REV_CHANGES,
        truncated: false,
        git: { branch: "main", dirty: true },
      };
      if (Array.isArray(custom)) {
        return { status: 200, data: { ...baseData, files: custom } };
      }
      if (custom && typeof custom === "object") {
        return { status: 200, data: { ...baseData, ...custom } };
      }
      return {
        status: 200,
        data: {
          ...baseData,
          files: [
            { section: "unstaged", path: "src/app.ts", status: "M", additions: 4, deletions: 2 },
            { section: "staged", path: "README.md", status: "M", additions: 2, deletions: 0 },
          ],
        },
      };
    }
    if (pathname === "/api/workspace/change") {
      const targetPath = String(body.path || "src/app.ts");
      const section = String(body.section || "unstaged");
      const repository = typeof body.repository === "string" ? body.repository : "";
      const diffs = state.workspaceDiffs;
      let matched = null;
      if (typeof diffs === "function") {
        matched = diffs({ path: targetPath, section, repository, body });
      } else if (diffs && typeof diffs === "object") {
        matched = diffs[`${repository}::${section}::${targetPath}`] ?? diffs[`${section}::${targetPath}`] ?? diffs[targetPath] ?? diffs["*"] ?? null;
      }
      const effectiveRoot =
        state.workspaceChanges && !Array.isArray(state.workspaceChanges) && typeof state.workspaceChanges.root === "string"
          ? state.workspaceChanges.root
          : WORKSPACE_ROOT_ALPHA;
      const baseData = {
        ok: true,
        root: effectiveRoot,
        revision: PARITY_HEX_REV_CHANGE,
        path: targetPath,
        section,
        ...(repository ? { repository } : {}),
        kind: "text",
        truncated: false,
        diff: PARITY_WORKSPACE_DIFF_TEXT,
        git: { branch: "main", dirty: true },
      };
      if (typeof matched === "string") {
        return { status: 200, data: { ...baseData, diff: matched } };
      }
      if (matched && typeof matched === "object") {
        return { status: 200, data: { ...baseData, ...matched, path: targetPath, section } };
      }
      return { status: 200, data: baseData };
    }
    if (pathname === "/api/workspace/paths-exist") {
      const paths = Array.isArray(body.paths) ? body.paths : [];
      const results = Object.fromEntries(
        paths.map(p => [String(p), state.workspacePathsExist ? true : { exists: true, kind: "file", workspaceRelativePath: String(p) }]),
      );
      return { status: 200, data: { ok: true, results } };
    }
    if (pathname === "/api/workspace/file-capabilities") {
      const p = String(body.path || "src/app.ts");
      return {
        status: 200,
        data: {
          ok: true,
          exists: true,
          kind: "file",
          outsideWorkspace: false,
          workspaceRelativePath: p,
          canPreview: true,
          canOpenBrowserDesktop: true,
          canOpenBrowserAndroid: false,
          canReveal: true,
          canOpenIn: true,
          openInCategory: "text",
          size: 428,
        },
      };
    }
    if (pathname === "/api/workspace/open-in-targets") {
      return {
        status: 200,
        data: {
          ok: true,
          root: WORKSPACE_ROOT_ALPHA,
          targets: [{ id: "vscode", label: "VS Code", kind: "editor", available: true }],
        },
      };
    }
    if (pathname === "/api/workspace/context") {
      return { status: 200, data: { ok: true, root: WORKSPACE_ROOT_ALPHA, git: { branch: "main", dirty: true } } };
    }
    return null;
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port || 80}`);
    const pathname = reqUrl.pathname;
    const method = req.method || "GET";

    if (extraRouteHandler && (await extraRouteHandler(req, res, pathname))) {
      return;
    }

    if (pathname === "/parity-seed.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'></head><body></body></html>");
      return;
    }

    if (pathname.startsWith("/preview/")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'self' 'unsafe-inline'; frame-src 'none'; object-src 'none'",
      });
      res.end(state.workspaceFiles["demo.html"]);
      return;
    }

    if (pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      res.write(": parity-sse-ready\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (pathname.startsWith("/api/images/")) {
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": String(PARITY_MESSAGE_IMAGE_PNG_BUFFER.length),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(PARITY_MESSAGE_IMAGE_PNG_BUFFER);
      return;
    }

    if (pathname.startsWith("/api/")) {
      const sendJson = (statusCode, payload) => {
        state.apiLog.push(`${method} ${pathname} -> ${statusCode}`);
        if (state.apiLog.length > 60) state.apiLog.shift();
        if (res.writableEnded) return;
        res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(payload));
      };

      if (pathname === "/api/login-status") {
        sendJson(200, { loginLocked: false });
        return;
      }
      if (pathname === "/api/connect" && method === "POST") {
        const body = await readJsonBody(req);
        const clientIdError = validateMockConnectClientId(body);
        if (clientIdError) {
          sendJson(clientIdError.status, clientIdError.payload);
          return;
        }
        if (String(body.key || "").trim() === PARITY_ACCESS_KEY) {
          state.authenticated = true;
          sendJson(200, { ok: true });
        } else {
          sendJson(401, { ok: false, message: "访问密钥不正确，请核对后重试。" });
        }
        return;
      }
      if (pathname === "/api/logout" && method === "POST") {
        state.authenticated = false;
        sendJson(200, { ok: true });
        return;
      }
      if (pathname === "/api/session") {
        if (!state.authenticated) {
          sendJson(401, { ok: false, message: "需要输入访问密钥" });
          return;
        }
        const isDesktop = state.transportMode === "desktop";
        sendJson(200, {
          ok: true,
          transport: isDesktop ? "desktop" : "remote",
          readOnly: state.readOnly,
          serviceConnected: true,
          allowApprovals: !state.readOnly,
          claudeAllowApprovals: !state.readOnly,
          antigravityAllowApprovals: !state.readOnly,
          serverVersion: "1.9.0-parity",
          appVersion: "1.9.0-parity",
          sharedSettings: state.sharedSettings.snapshot,
          device: { id: isDesktop ? "dev-parity-desktop" : "dev-parity-mobile", createdAtMs: FROZEN_NOW_MS - 86400_000 },
          capabilities: {
            claudeSessions: true,
            claudeProjectTrust: true,
            claudeSubscriptionUsage: true,
            antigravitySessions: true,
            antigravityUsage: true,
            imageInput: true,
            localFileInput: true,
            unifiedStagedInputs: true,
            stagedVideoPreview: true,
            desktopCodexImageInput: isDesktop,
            projectlessCreation: true,
            sendText: true,
            queue: true,
            remoteQueue: true,
            queuedImageRemoval: true,
            queuedImageEditing: true,
            queuedDraftEditing: true,
            queueEditRecovery: true,
            queueSendRecovery: true,
            queuedWithdrawDraft: true,
            queueInsertAnchor: true,
            messageEditModelSettings: true,
            promptOptimization: true,
            promptOptimizationSettings: true,
            fastMode: true,
            workspacePathsExist: state.workspacePathsExist === true,
            serviceFastMode: true,
            sessionPermissions: true,
            instancePermissions: true,
            codexSessionDefaults: true,
            sessionMetrics: true,
            goalComposer: true,
            compactionQueueSend: true,
            compactionItemEvents: true,
            sideThreads: true,
            serviceSideThreads: true,
            sideIdleRelease: true,
            subagents: true,
            serviceSubagents: true,
            fork: true,
            releaseExternalHolders: true,
            agyOnboardingTerminal: isDesktop,
            codexTurnRetry: true,
            warmSession: true,
            warmSessionUnified: true,
            quotedReferences: true,
            workspaceMentionSearch: true,
            scheduledMessages: true,
            scheduledMessageEditing: true,
            scheduledMessageWithdrawal: true,
            management: false,
            desktopRemoteAccess: isDesktop,
            desktopInstanceApiSettings: isDesktop,
            desktopMcpManagement: isDesktop,
            desktopSkillsManagement: isDesktop,
            unifiedMcp: true,
            unifiedSkills: true,
            sharedSettings: true,
            nativePermanentDeletion: true,
            conversationNaming: true,
            conversationNamingMessages: true,
            workspaceFilePreview: true,
            sendShortcut: true,
            sessionSendMode: true,
            workspaceHtmlPreview: isDesktop,
            workspaceChangesLive: true,
            workspaceOpenIn: isDesktop,
            workspacePathsExist: true,
            workspaceFileCapabilities: true,
            ...(state.extraCapabilities ?? {}),
          },
        });
        return;
      }

      if (!state.authenticated) {
        sendJson(401, { ok: false, message: "授权已失效" });
        return;
      }

      const body = method === "POST" ? await readJsonBody(req) : {};

      if (pathname.startsWith("/api/desktop/remote-access/")) {
        const sub = pathname.slice("/api/desktop/remote-access/".length);
        const preset = buildRemoteAccessPreset(state.remoteAccessPreset);
        if (sub === "credentials") {
          sendJson(200, preset.credentials);
          return;
        }
        sendJson(200, preset.statusPayload);
        return;
      }

      if (pathname === "/api/workspace/html-preview-session" && method === "POST") {
        const leaseId = "lease-parity-demo";
        const url = `http://${PREVIEW_LEASE_HOST}:${port}/preview/${leaseId}/${encodeURIComponent(String(body.path || "demo.html"))}`;
        sendJson(200, { ok: true, leaseId, url });
        return;
      }
      if (pathname.startsWith("/api/workspace/html-preview-session/") && method === "DELETE") {
        sendJson(200, { ok: true });
        return;
      }

      if (pathname.startsWith("/api/action/")) {
        const receiptId = String(req.headers["idempotency-key"] || "parity-act-1");
        if (typeof actionHandler === "function") {
          const custom = await actionHandler(pathname, body, { req, receiptId });
          if (custom) {
            sendJson(custom.status ?? 200, custom.data ?? { ok: true });
            return;
          }
        }
        if (pathname === "/api/action/deleteThread") {
          const tid = String(body.threadId || "").trim();
          if (tid) {
            delete state.threads[tid];
            delete state.historyByThread[tid];
          }
          sendJson(200, {
            requestId: receiptId,
            state: "completed",
            result: { ok: true, deleted: true, threadId: tid },
          });
          return;
        }
        sendJson(200, { requestId: receiptId, state: "completed", result: { ok: true } });
        return;
      }

      const handled = await handleApiPayload(pathname, body);
      if (handled?.hold) {
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          heldResponses.delete(release);
          if (!res.writableEnded) {
            res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, message: "loading cancelled" }));
          }
        };
        heldResponses.add(release);
        req.on("close", () => {
          released = true;
          heldResponses.delete(release);
        });
        return;
      }
      if (handled) {
        sendJson(handled.status, handled.data);
        return;
      }
      sendJson(200, { ok: true });
      return;
    }

    if (pathname === "/app-resources.json") {
      // 返回同源真实存在的精简核心资源列表（避免 files: [] 触发 SW 校验报错横幅）。
      const candidateFiles = [
        { webPath: "/", diskPath: "index.html", contentType: "text/html; charset=utf-8" },
        { webPath: "/style.css", diskPath: "style.css", contentType: "text/css; charset=utf-8" },
        { webPath: "/app.js", diskPath: "app.js", contentType: "application/javascript; charset=utf-8" },
        { webPath: "/platform.js", diskPath: "platform.js", contentType: "application/javascript; charset=utf-8" },
        { webPath: "/pwa.js", diskPath: "pwa.js", contentType: "application/javascript; charset=utf-8" },
      ];
      const files = [];
      const versionHash = createHash("sha256");
      for (const item of candidateFiles) {
        const full = path.join(resolvedAssetRoot, item.diskPath);
        if (!existsSync(full)) continue;
        const buf = readFileSync(full);
        const sha256 = createHash("sha256").update(buf).digest("hex");
        versionHash.update(item.webPath).update(sha256);
        files.push({ path: item.webPath, sha256, size: buf.length, contentType: item.contentType });
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          minShellVersion: 1,
          version: versionHash.digest("hex"),
          files,
        }),
      );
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
    if (pathname === "/" || pathname === "/index.html" || pathname === "/file-preview.html") {
      res.setHeader("Content-Security-Policy", buildProductionParityCsp(port, { desktop: state.transportMode === "desktop" }));
      res.setHeader("X-Frame-Options", "DENY");
    }
    if (injectScriptSrc && (pathname === "/" || pathname === "/index.html")) {
      const indexPath = path.join(resolvedAssetRoot, "index.html");
      const html = readFileSync(indexPath, "utf8").replace("</body>", `<script type="module" src="${injectScriptSrc}"></script></body>`);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    await serveHarnessStaticAsset(res, pathname, { assetRoot: resolvedAssetRoot, defaultIndex: true });
  });

  server.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port || 80}`);
    if (reqUrl.pathname !== "/api/events/ws" || !state.authenticated) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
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
            const rpcPath = resolveWsRpcPath(msg.action);
            const result = await handleApiPayload(rpcPath, msg.payload || {});
            if (result?.hold) {
              // 加载态挂起，不回发 rpcResult，直到切场景关闭连接
              return;
            }
            state.apiLog.push(`WS ${msg.action} -> ${result ? result.status : 404}`);
            if (state.apiLog.length > 60) state.apiLog.shift();
            sendText(
              JSON.stringify({
                method: "remote/rpcResult",
                id: msg.id,
                status: result ? result.status : 404,
                body: result ? result.data : { ok: false, message: `Unsupported WS action: ${msg.action}` },
              }),
            );
          }
        } catch {}
      },
      onClose: () => wsClients.delete(client),
    });
    wsClients.add(client);
    client.sendText(JSON.stringify({ method: "remote/streamReady", channelEpoch: "parity-epoch-1", cursor: 1, pingSupported: true }));
  });

  port = await listenOnSafeRandomPort(server);

  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    getState: () => state,
    setState,
    resetState,
    setActionHandler(fn) {
      actionHandler = typeof fn === "function" ? fn : null;
    },
    releasePendingLoading,
    pushEvent,
    async close() {
      releasePendingLoading();
      for (const client of wsClients) client.close();
      wsClients.clear();
      for (const sse of sseClients) {
        try {
          sse.end();
        } catch {}
      }
      sseClients.clear();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

export async function startManagerStaticServer({ assetRoot } = {}) {
  if (!assetRoot) {
    throw new Error("startManagerStaticServer 必须显式传入 assetRoot");
  }
  const resolvedAssetRoot = path.resolve(assetRoot);
  const server = http.createServer(async (req, res) => {
    const pathname = (req.url || "/").split("?")[0];

    if (pathname === "/parity-seed.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'></head><body></body></html>");
      return;
    }
    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    await serveHarnessStaticAsset(res, pathname, { assetRoot: resolvedAssetRoot, defaultIndex: true });
  });
  const port = await listenOnSafeRandomPort(server);
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}
