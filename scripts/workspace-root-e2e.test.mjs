import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { CdpClient } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { harnessResourceContentTypes } from "./harness-resources.mjs";
import { buildInstanceSettingsRecord } from "./parity/fixtures/parity-fixtures.mjs";
import { attachWebSocketConnection as attachSimpleWs, readJsonBody, validateMockConnectClientId } from "./parity/mock-harness-server.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets", "harness");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const PREVIEW_LEASE_HOST = `elves-preview-${"a".repeat(40)}.localhost`;
const VALID_ACCESS_KEY = "Elves-E2E-Secret-Key-2026!";

const ONE_PIXEL_PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

function resolveMime(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  return harnessResourceContentTypes[ext] || "application/octet-stream";
}

function buildStrictCsp(port, { desktop = true } = {}) {
  const frameSrc = desktop ? `'self' http://*.localhost:${port}` : "'self'";
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "style-src-attr 'unsafe-inline'",
    "style-src-elem 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss:",
    `frame-src ${frameSrc}`,
    "object-src 'none'",
    "base-uri 'self'",
  ].join("; ");
}

async function startMockHarnessServer() {
  const wsClients = new Set();
  const wsWaiters = new Set();
  const state = {
    mode: "desktop",
    authenticated: true,
    wsGate: null,
    sessionBusy: false,
    failedProbes: 0,
    loginLocked: false,
    sendDelayMs: 0,
    sendGate: null,
    onSendArrived: null,
    apiLog: [],
    sendCalls: [],
    createCalls: [],
    removeProjectCalls: [],
    removedProjectIds: [],
    rejectProjectRemoval: false,
    readOnly: false,
    apiModels: null,
    claudeModels: null,
    rejectApiSave: false,
    sharedEpoch: "shared-e2e",
    sharedRevision: 1,
    sharedInstanceRevision: 1,
    modelReads: [],
    contextProbe: false,
    metricsReads: [],
    agyOnly: false,
    displayedInstances: { "codex:local": true, "claude:local": true },
    sidebarInstances: null,
    approveCalls: [],
    answerCalls: [],
    logoutCalls: 0,
    revokedLeases: [],
    activeLeases: new Map(),
    pendingRequests: [],
    queuedByThread: {},
    queueRevision: 1,
    sideThreadsByParent: {},
    serviceSideThreads: false,
    steerCalls: [],
    threads: {
      "th-e2e-1": {
        id: "th-e2e-1",
        nativeId: "codex-native-1",
        title: "重构验收对话",
        backend: "codex",
        instanceId: "codex:local",
        projectId: "elves-project-e2e-alpha",
        cwd: "E:/code/elves-alpha",
        updatedAt: Math.floor(Date.now() / 1000) - 60,
        status: { type: "idle" },
        hasUnreadTurn: false,
      },
      "th-e2e-2": {
        id: "th-e2e-2",
        nativeId: "claude-native-2",
        title: "安全审计记录",
        backend: "claude",
        instanceId: "claude:local",
        projectId: "elves-project-e2e-beta",
        cwd: "E:/code/elves-beta",
        updatedAt: Math.floor(Date.now() / 1000) - 300,
        status: { type: "idle" },
        hasUnreadTurn: false,
      },
    },
    historyByThread: {
      "th-e2e-1": [
        {
          id: "turn-init-1",
          status: "completed",
          items: [
            { id: "msg-u-1", type: "userMessage", text: "请简要总结本次生产切流的核心变更" },
            { id: "msg-a-1", type: "agentMessage", status: "completed", text: "已完成 React 19 生产切流与旧命令式视图清场。" },
          ],
        },
      ],
      "th-e2e-2": [
        {
          id: "turn-b-1",
          status: "completed",
          items: [{ id: "msg-u-b1", type: "userMessage", text: "检查严格 CSP 策略" }],
        },
      ],
    },
  };

  let port = 0;

  const pushEvent = event => {
    let payload = event;
    if (event?.method === "remote/settingsChanged" && event.params?.kind === "instance") {
      const eventEpoch = event.params.epoch;
      if (!eventEpoch || eventEpoch === state.sharedEpoch) {
        const nextRev =
          typeof event.params.instanceRevision === "number"
            ? Math.max(state.sharedInstanceRevision + 1, event.params.instanceRevision)
            : state.sharedInstanceRevision + 1;
        state.sharedInstanceRevision = nextRev;
        payload = {
          ...event,
          params: {
            ...event.params,
            epoch: eventEpoch || state.sharedEpoch,
            instanceRevision: nextRev,
          },
        };
      }
    }
    const text = JSON.stringify(payload);
    for (const client of wsClients) client.sendText(text);
  };

  const handleReadApi = (pathname, body = {}) => {
    if (pathname === "/api/channels") return { status: 200, data: { version: 1, channels: [] } };
    if (pathname === "/api/read/sidebar") {
      state.sidebarInstances = body.enabledInstanceIds;
      const t1 = state.threads["th-e2e-1"];
      const t2 = state.threads["th-e2e-2"];
      return {
        status: 200,
        data: {
          projects: [
            { id: "elves-project-e2e-alpha", name: "Elves Alpha", path: "E:/code/elves-alpha", cwd: "E:/code/elves-alpha", threads: [t1] },
            { id: "elves-project-e2e-beta", name: "Elves Beta", path: "E:/code/elves-beta", cwd: "E:/code/elves-beta", threads: [t2] },
          ].filter(project => !state.removedProjectIds.includes(project.id)),
          removedProjectIds: state.removedProjectIds,
          recent: [t1, t2].filter(t => !state.removedProjectIds.includes(t.projectId)),
          threads: [t1, t2].filter(t => !state.removedProjectIds.includes(t.projectId)),
          pinnedThreads: [],
          hasMore: false,
          nextCursor: null,
        },
      };
    }
    if (pathname === "/api/read/models") {
      state.modelReads.push(body);
      if (state.apiModels && body.instanceId === "codex:local") {
        return { status: 200, data: { data: state.apiModels, defaultModel: "gpt-test" } };
      }
      if (state.claudeModels && body.instanceId === "claude:local") {
        return { status: 200, data: { data: state.claudeModels, defaultModel: "default-test" } };
      }
      return {
        status: 200,
        data: {
          data: [
            {
              model: "gpt-5.4",
              displayName: "GPT-5.4",
              supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
              defaultReasoningEffort: "medium",
            },
          ],
          defaultModel: "gpt-5.4",
          defaultReasoningEffort: "medium",
          ultraReasoningEnabled: true,
        },
      };
    }
    if (pathname === "/api/read/sessionMetrics") {
      state.metricsReads.push(body);
      return { status: 200, data: { ok: true, threadId: body.threadId, backend: body.backend, metrics: { totalTokens: 450000 } } };
    }
    if (pathname === "/api/read/thread") {
      const tid = String(body.threadId || "th-e2e-1");
      const thread = state.threads[tid] || state.threads["th-e2e-1"];
      return {
        status: 200,
        data: {
          thread: {
            ...thread,
            requests: state.pendingRequests.filter(r => r.threadId === tid),
            requestsEpoch: "e2e-req-1",
            requestsRevision: state.pendingRequests.length,
            queuedMessages: state.queuedByThread[tid] || [],
            queueEpoch: "q-1",
            queueRevision: state.queueRevision,
          },
        },
      };
    }
    if (pathname === "/api/read/history") {
      const tid = String(body.threadId || "th-e2e-1");
      const turns = state.historyByThread[tid] || [];
      return { status: 200, data: { threadId: tid, data: turns, nextCursor: null, totalTurns: turns.length } };
    }
    if (pathname === "/api/read/queue") {
      const tid = String(body.threadId || "th-e2e-1");
      const queuedMessages = state.queuedByThread[tid] || [];
      return { status: 200, data: { threadId: tid, queuedMessages, queuedEdits: [], queueEpoch: "q-1", queueRevision: state.queueRevision } };
    }
    if (pathname === "/api/read/relatedThreads") {
      const tid = String(body.threadId || "th-e2e-1");
      return {
        status: 200,
        data: {
          ok: true,
          threadId: tid,
          subagents: [],
          completedSubagents: [],
          completedSubagentCount: 0,
          sideThreads: state.sideThreadsByParent[tid] || [],
          subagentsComplete: true,
          sideThreadsComplete: true,
        },
      };
    }
    if (pathname === "/api/read/backgroundTasks" || pathname === "/api/read/backgroundTaskRecords") {
      return { status: 200, data: { tasks: [], records: [] } };
    }
    if (pathname === "/api/settings/shared") {
      const patch = body.patch && typeof body.patch === "object" ? body.patch : null;
      if (patch) {
        if (patch.sessionInstances !== undefined) state.displayedInstances = patch.sessionInstances;
        state.sharedRevision += 1;
      }
      return {
        status: 200,
        data: {
          ok: true,
          snapshot: {
            revision: state.sharedRevision,
            epoch: state.sharedEpoch,
            instanceRevision: state.sharedInstanceRevision,
            stored: { sessionInstances: state.displayedInstances },
            settings: {
              sessionTypes: { codex: true, claude: true, antigravity: false },
              sessionInstances: state.displayedInstances,
              sessionFilter: "all",
              conversationWidth: 950,
              projectThreadLimit: 10,
              sendShortcut: "enter",
              sessionSendMode: "queue",
              sidebar: {
                mode: null,
                chats: null,
                projects: null,
                pinned: null,
                showPinned: false,
                prioritySort: "default",
              },
              newChat: {},
              notifications: { enabled: false, approval: true, question: true, completed: true, failed: false },
              conversationNaming: {
                enabled: true,
                instanceId: "codex:local",
                model: "gpt-5.4",
                systemPrompt: "请简短命名",
                maxTitleChars: 36,
                refreshEnabled: true,
              },
            },
          },
        },
      };
    }
    if (pathname === "/api/workspace/files") {
      return {
        status: 200,
        data: {
          ok: true,
          files: [
            { path: "README.md", name: "README.md", kind: "file", size: 128 },
            { path: "demo.html", name: "demo.html", kind: "file", size: 96 },
            { path: "src/app.ts", name: "app.ts", kind: "file", size: 256 },
          ],
        },
      };
    }
    if (pathname === "/api/workspace/file" || pathname === "/api/workspace/preview") {
      const targetPath = String(body.path || "README.md");
      if (targetPath === "demo.html") {
        return {
          status: 200,
          data: {
            ok: true,
            kind: "text",
            path: "demo.html",
            text: "<!doctype html><html><body><h1>Demo HTML</h1></body></html>",
            size: 60,
            revision: "rev-demo-1",
          },
        };
      }
      return {
        status: 200,
        data: {
          ok: true,
          kind: "text",
          path: targetPath,
          text: `# Elves Workspace E2E\n\nStandalone preview loaded for \`${targetPath}\`.\n`,
          size: 72,
          revision: "rev-readme-1",
        },
      };
    }
    if (pathname === "/api/workspace/changes") {
      return {
        status: 200,
        data: {
          ok: true,
          revision: "chg-rev-1",
          files: [{ path: "src/app.ts", section: "unstaged", status: "M", additions: 2, deletions: 1, repository: "" }],
        },
      };
    }
    if (pathname === "/api/workspace/change") {
      return {
        status: 200,
        data: {
          ok: true,
          path: String(body.path || "src/app.ts"),
          section: String(body.section || "unstaged"),
          repository: String(body.repository || ""),
          diff: [
            "diff --git a/src/app.ts b/src/app.ts",
            "--- a/src/app.ts",
            "+++ b/src/app.ts",
            "@@ -1,3 +1,4 @@",
            " export function boot() {",
            "-  return 'legacy';",
            "+  return 'elves-react-19';",
            "+  // OPT-011 diff verified",
            " }",
          ].join("\n"),
        },
      };
    }
    if (pathname === "/api/workspace/open-in-targets") {
      return { status: 200, data: { ok: true, root: "E:/code/elves-alpha", targets: [] } };
    }
    return null;
  };

  const resolveWsRpcPath = action => {
    const clean = String(action || "").trim();
    if (clean === "settings/shared") return "/api/settings/shared";
    if (clean.startsWith("workspace/")) return `/api/${clean}`;
    return `/api/read/${clean}`;
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port || 80}`);
    const pathname = reqUrl.pathname;
    const method = req.method || "GET";

    if (pathname.startsWith("/preview/")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src 'self' 'unsafe-inline'; frame-src 'none'; object-src 'none'",
      });
      res.end("<!doctype html><html><body><h1 id='preview-heading'>Elves Sandboxed HTML OK</h1></body></html>");
      return;
    }

    if (pathname.startsWith("/api/")) {
      const sendJson = (status, data) => {
        state.apiLog.push(`${method} ${pathname} -> ${status}`);
        if (state.apiLog.length > 40) state.apiLog.shift();
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(data));
      };

      if (pathname === "/api/login-status") {
        sendJson(200, { loginLocked: state.loginLocked });
        return;
      }

      if (pathname === "/api/connect" && method === "POST") {
        const body = await readJsonBody(req);
        const clientIdError = validateMockConnectClientId(body);
        if (clientIdError) {
          sendJson(clientIdError.status, clientIdError.payload);
          return;
        }
        if (String(body.key || "").trim() === VALID_ACCESS_KEY) {
          state.authenticated = true;
          sendJson(200, { ok: true });
        } else {
          sendJson(401, { ok: false, message: "访问密钥不正确，请核对后重试。" });
        }
        return;
      }

      if (pathname === "/api/logout" && method === "POST") {
        state.logoutCalls += 1;
        state.authenticated = false;
        sendJson(200, { ok: true });
        return;
      }

      if (pathname === "/api/session") {
        if (state.sessionBusy) {
          state.failedProbes++;
          sendJson(503, { ok: false, message: "Harness busy" });
          return;
        }
        if (!state.authenticated) {
          sendJson(401, { ok: false, message: "需要输入访问密钥" });
          return;
        }
        const isDesktop = state.mode === "desktop";
        sendJson(200, {
          ok: true,
          transport: isDesktop ? "desktop" : "remote",
          serviceConnected: !state.agyOnly,
          sharedSettings: handleReadApi("/api/settings/shared").data.snapshot,
          readOnly: state.readOnly,
          allowApprovals: !state.readOnly,
          claudeAllowApprovals: !state.readOnly,
          antigravityAllowApprovals: !state.readOnly,
          serverVersion: "1.9.0-e2e",
          appVersion: "1.9.0-e2e",
          device: { id: isDesktop ? "dev-desktop-local" : "dev-remote-web", createdAtMs: 1734000000000 },
          capabilities: {
            desktopRemoteAccess: isDesktop,
            sessionMetrics: state.contextProbe,
            desktopInstanceApiSettings: isDesktop,
            claudeSessions: true,
            antigravitySessions: true,
            sharedSettings: true,
            nativePermanentDeletion: true,
            conversationNaming: true,
            workspaceFilePreview: true,
            workspaceHtmlPreview: isDesktop,
            workspaceChangesLive: true,
            workspaceOpenIn: isDesktop,
            ...(state.serviceSideThreads ? { serviceSideThreads: true, queueSendNow: true } : {}),
          },
        });
        return;
      }

      if (!state.authenticated) {
        sendJson(401, { ok: false, message: "授权已失效" });
        return;
      }

      const body = method === "POST" ? await readJsonBody(req) : {};

      const readHandled = handleReadApi(pathname, body);
      if (readHandled) {
        sendJson(readHandled.status, readHandled.data);
        return;
      }

      if (pathname === "/api/settings/environments") {
        sendJson(200, {
          instances: [
            { id: "codex:local", backend: "codex", label: "Codex 本机", installed: !state.agyOnly, ready: !state.agyOnly, legacyDefault: !state.agyOnly },
            { id: "claude:local", backend: "claude", label: "Claude 本机", installed: !state.agyOnly, ready: !state.agyOnly, legacyDefault: false },
            {
              id: "antigravity:local",
              backend: "antigravity",
              label: "Antigravity 本机",
              installed: state.agyOnly || state.contextProbe,
              ready: state.agyOnly || state.contextProbe,
              legacyDefault: false,
            },
          ],
        });
        return;
      }
      if (pathname === "/api/settings/instance-api" && state.apiModels && body.instanceId === "codex:local") {
        if (body.operation === "save") {
          if (state.rejectApiSave) {
            sendJson(409, { ok: false, message: "实例版本已变化" });
            return;
          }
          state.apiModels = body.models.map(row => ({
            model: row.request,
            displayName: row.alias || row.request,
            hiddenByInstance: row.request === "hidden-test",
          }));
        }
        sendJson(200, {
          ok: true,
          revision: "inst-rev-1",
          preferenceRevision: "pref-rev-1",
          url: "https://example.invalid/v1",
          key: "test-only",
          models: state.apiModels.map(row => ({ request: row.model, alias: row.displayName, context: 200000 })),
        });
        return;
      }
      if (pathname === "/api/settings/instance") {
        const record = buildInstanceSettingsRecord(body.instanceId, body.section);
        if (Array.isArray(record.models)) {
          record.models = record.models.map(item => ({
            model: item.model || item.id,
            displayName: item.displayName || item.label || item.model || item.id,
            ...(item.description != null ? { description: item.description } : {}),
            ...(item.hiddenByInstance != null ? { hiddenByInstance: item.hiddenByInstance } : {}),
          }));
        }
        if (state.apiModels && body.instanceId === "codex:local" && record.connection) {
          record.connection.mode = "api";
          record.models = state.apiModels;
          Object.assign(record.settings, { todo: true, memories: true, multiAgent: true, goals: true, hiddenModelIds: ["hidden-test"] });
        }
        sendJson(200, record);
        return;
      }

      if (pathname === "/api/settings/conversation-naming") {
        sendJson(200, {
          defaults: { enabled: true, instanceId: "codex:local", model: "gpt-5.4", systemPrompt: "请简短命名", maxTitleChars: 36, refreshEnabled: true },
          status: { ready: true },
        });
        return;
      }

      if (pathname === "/api/settings/permissions" || pathname === "/api/settings/instructions") {
        sendJson(200, { ok: true, mode: "default", content: "", revision: 1 });
        return;
      }

      if (pathname === "/api/settings/mcp" || pathname === "/api/settings/skills" || pathname === "/api/settings/hooks") {
        sendJson(200, { ok: true, items: [], servers: [], skills: [], hooks: [], instances: [] });
        return;
      }

      if (pathname.startsWith("/api/desktop/remote-access/")) {
        const sub = pathname.slice("/api/desktop/remote-access/".length);
        if (sub === "credentials") {
          sendJson(200, {
            status: "ok",
            hasAccessKey: true,
            maskedKey: "Elves-***-2026!",
            devices: [{ id: "dev-desktop-local", label: "本机", current: true }],
          });
          return;
        }
        sendJson(200, {
          status: "ok",
          enabled: false,
          running: false,
          listenPort: 45222,
          readOnly: false,
          devices: [{ id: "dev-desktop-local", label: "本机", current: true }],
          settings: { enabled: false, port: 45222, readOnly: false },
        });
        return;
      }

      if (pathname === "/api/workspace/html-preview-session" && method === "POST") {
        const leaseId = `lease-e2e-${Date.now().toString(36)}`;
        const url = `http://${PREVIEW_LEASE_HOST}:${port}/preview/${leaseId}/${encodeURIComponent(String(body.path || "demo.html"))}`;
        state.activeLeases.set(leaseId, { path: body.path, url });
        sendJson(200, { ok: true, leaseId, url });
        return;
      }

      if (pathname.startsWith("/api/workspace/html-preview-session/") && method === "DELETE") {
        const leaseId = decodeURIComponent(pathname.slice("/api/workspace/html-preview-session/".length));
        state.activeLeases.delete(leaseId);
        state.revokedLeases.push(leaseId);
        sendJson(200, { ok: true });
        return;
      }

      if (pathname === "/api/action/send" && method === "POST") {
        const receiptId = String(req.headers["idempotency-key"] || `send-${Date.now()}`);
        state.sendCalls.push({ receiptId, body });
        if (typeof state.onSendArrived === "function") {
          const notify = state.onSendArrived;
          state.onSendArrived = null;
          notify({ receiptId, body });
        }
        if (state.sendGate) await state.sendGate;
        if (state.sendDelayMs > 0) await new Promise(r => setTimeout(r, state.sendDelayMs));
        const tid = String(body.threadId || "th-e2e-1");
        const turnId = `turn-sent-${state.sendCalls.length}`;
        const messageId = `msg-user-sent-${state.sendCalls.length}`;
        const promptText = String(body.prompt || body.text || "");
        const turnRecord = { id: turnId, status: "completed", items: [{ id: messageId, type: "userMessage", text: promptText }] };
        state.historyByThread[tid] = [...(state.historyByThread[tid] || []), turnRecord];
        sendJson(200, {
          requestId: receiptId,
          state: "completed",
          result: { ok: true, threadId: tid, turnId, messageId, deliveryState: "accepted" },
        });
        pushEvent({
          method: "item/completed",
          params: { threadId: tid, turnId, item: { id: messageId, type: "userMessage", text: promptText } },
        });
        return;
      }

      if (pathname === "/api/action/approve" && method === "POST") {
        const receiptId = String(req.headers["idempotency-key"] || `apr-${Date.now()}`);
        state.approveCalls.push(body);
        state.pendingRequests = state.pendingRequests.filter(r => r.id !== body.requestId);
        sendJson(200, { requestId: receiptId, state: "completed", result: { ok: true } });
        pushEvent({ method: "serverRequest/resolved", params: { threadId: body.threadId || "th-e2e-1", requestId: body.requestId } });
        return;
      }

      if (pathname === "/api/action/answer" && method === "POST") {
        const receiptId = String(req.headers["idempotency-key"] || `ans-${Date.now()}`);
        state.answerCalls.push(body);
        state.pendingRequests = state.pendingRequests.filter(r => r.id !== body.requestId);
        sendJson(200, { requestId: receiptId, state: "completed", result: { ok: true } });
        pushEvent({ method: "serverRequest/resolved", params: { threadId: body.threadId || "th-e2e-1", requestId: body.requestId } });
        return;
      }

      if (pathname === "/api/action/steerQueued" && method === "POST") {
        const receiptId = String(req.headers["idempotency-key"] || `steer-${Date.now()}`);
        const tid = String(body.threadId || "th-e2e-2");
        const messageId = String(body.messageId || "");
        state.steerCalls.push({ receiptId, threadId: tid, messageId });
        const list = (state.queuedByThread[tid] || []).map(item =>
          item.id === messageId
            ? {
                ...item,
                remoteQueueSource: "native",
                remoteDeliveryState: "accepted",
                canSendNow: false,
                submission: { status: "accepted" },
              }
            : item,
        );
        state.queuedByThread[tid] = list;
        state.queueRevision += 1;
        const target = list.find(item => item.id === messageId);
        sendJson(200, {
          requestId: receiptId,
          state: "completed",
          result: {
            ok: true,
            threadId: tid,
            messageId,
            clientUserMessageId: target?.clientUserMessageId || messageId,
            deliveryState: "accepted",
            queueEpoch: "q-1",
            queueRevision: state.queueRevision,
            queuedMessages: list,
          },
        });
        return;
      }

      if (pathname.startsWith("/api/action/")) {
        if (pathname === "/api/action/create") state.createCalls.push(body);
        const receiptId = String(req.headers["idempotency-key"] || `act-${Date.now()}`);
        if (pathname === "/api/action/createSideThread") {
          const parentThreadId = String(body?.threadId || body?.parentThreadId || "");
          const existingList = state.sideThreadsByParent[parentThreadId] || [];
          const seq = existingList.length + 1;
          const newSideId = `side-created-${parentThreadId}-${seq}`;
          const parentThread = state.threads[parentThreadId] || {};
          const newSideThread = {
            id: newSideId,
            threadId: newSideId,
            parentThreadId,
            title: `新建侧边会话 ${seq}`,
            backend: parentThread.backend || "codex",
            instanceId: parentThread.instanceId || "codex:local",
            projectId: parentThread.projectId || "elves-project-e2e-alpha",
            cwd: parentThread.cwd || "E:/code/elves-alpha",
            updatedAt: Math.floor(Date.now() / 1000),
            status: { type: "idle" },
            ephemeral: true,
            canPersist: true,
            hasUnreadTurn: false,
          };
          state.threads[newSideId] = newSideThread;
          state.historyByThread[newSideId] = [
            {
              id: `turn-init-${newSideId}`,
              status: "completed",
              items: [{ id: `msg-a-${newSideId}`, type: "agentMessage", status: "completed", text: `新建侧边会话 ${seq} 已就绪` }],
            },
          ];
          state.sideThreadsByParent[parentThreadId] = [
            ...existingList,
            {
              id: newSideId,
              threadId: newSideId,
              parentThreadId,
              title: newSideThread.title,
              backend: newSideThread.backend,
              instanceId: newSideThread.instanceId,
              status: { type: "idle" },
              ephemeral: true,
              canPersist: true,
              updatedAt: newSideThread.updatedAt,
            },
          ];
          sendJson(200, {
            requestId: receiptId,
            state: "completed",
            result: { ok: true, parentThreadId, threadId: newSideId, sideThread: newSideThread },
          });
          pushEvent({ method: "remote/sidebarChanged" });
          return;
        }
        if (pathname === "/api/action/removeProject") {
          state.removeProjectCalls.push(body);
          if (state.rejectProjectRemoval || state.readOnly) {
            sendJson(403, { message: "没有移除项目的权限" });
            return;
          }
          state.removedProjectIds.push(body.projectId);
          sendJson(200, { requestId: receiptId, state: "completed", result: { ok: true, projectId: body.projectId } });
          pushEvent({ method: "remote/sidebarChanged" });
          return;
        }
        sendJson(200, { requestId: receiptId, state: "completed", result: { ok: true } });
        return;
      }

      sendJson(200, { ok: true });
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

    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const abs = path.resolve(HARNESS_ROOT, rel);
    if (!abs.startsWith(HARNESS_ROOT) || !existsSync(abs)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    const content = readFileSync(abs);
    const headers = {
      "Content-Type": resolveMime(rel),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    };
    if (rel === "index.html" || rel === "file-preview.html") {
      headers["Content-Security-Policy"] = buildStrictCsp(port, { desktop: state.mode === "desktop" });
    }
    res.writeHead(200, headers);
    res.end(content);
  });

  server.on("upgrade", async (req, socket, head) => {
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
    if (state.wsGate) await state.wsGate;
    if (socket.destroyed) return;
    const accept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
    socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "\r\n"].join("\r\n"));
    const client = attachSimpleWs(socket, head, {
      onMessage: (raw, sendText) => {
        try {
          const msg = JSON.parse(raw);
          if (msg?.type === "ping") {
            sendText(JSON.stringify({ method: "remote/pong", id: msg.id ?? null }));
            return;
          }
          if (msg?.type === "rpc" && typeof msg.id === "string" && typeof msg.action === "string") {
            const rpcPath = resolveWsRpcPath(msg.action);
            const result = handleReadApi(rpcPath, msg.payload || {});
            state.apiLog.push(`WS ${msg.action} -> ${result ? result.status : 404}`);
            if (state.apiLog.length > 40) state.apiLog.shift();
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
    client.sendText(JSON.stringify({ method: "remote/streamReady", channelEpoch: "workspace-e2e", cursor: 0, events: [], pingSupported: true }));
    for (const waiter of [...wsWaiters]) waiter.resolve();
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;

  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    state,
    pushEvent,
    wsClients,
    waitForWsClient(timeoutMs = 5000) {
      if (wsClients.size > 0) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const waiter = {
          resolve: () => {
            clearTimeout(timer);
            wsWaiters.delete(waiter);
            resolve();
          },
          reject: err => {
            clearTimeout(timer);
            wsWaiters.delete(waiter);
            reject(err);
          },
        };
        const timer = setTimeout(() => {
          wsWaiters.delete(waiter);
          reject(new Error(`等待实时事件 WebSocket 建立超时（${timeoutMs}ms）；apiLog=${JSON.stringify(state.apiLog.slice(-12))}`));
        }, timeoutMs);
        wsWaiters.add(waiter);
      });
    },
    async close() {
      const closeErr = new Error("Mock harness server closed before WebSocket connected");
      for (const waiter of [...wsWaiters]) waiter.reject(closeErr);
      wsWaiters.clear();
      for (const client of wsClients) client.close();
      wsClients.clear();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

async function waitFor(cdp, expr, { timeoutMs = 10000, intervalMs = 50, label = expr, mock = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await cdp.eval(expr);
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  const snap = await cdp
    .eval(`({
      text: (document.body?.innerText || "").slice(0, 300),
      dialogs: document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length,
      paneHtmlLen: (document.querySelector('[data-role="conversation-pane"]')?.innerHTML || "").length,
      paneText: (document.querySelector('[data-role="conversation-pane"]')?.innerText || "").slice(0, 200),
    })`)
    .catch(() => ({}));
  throw new Error(
    `等待条件超时（${timeoutMs}ms）：${label}；snap=${JSON.stringify(snap)}；apiLog=${JSON.stringify(mock?.state?.apiLog?.slice(-12) || [])}${lastError ? `；最后错误：${lastError.message}` : ""}`,
  );
}

function attachErrorCollectors(cdp) {
  const consoleErrors = [];
  const cspErrors = [];
  cdp.on("Runtime.consoleAPICalled", params => {
    if (params.type === "error") {
      const text = (params.args || []).map(a => a.value ?? a.description ?? "").join(" ");
      consoleErrors.push(text);
    }
  });
  cdp.on("Log.entryAdded", params => {
    const entry = params.entry || {};
    if (entry.level === "error") {
      const text = `${entry.source || ""}: ${entry.text || ""}${entry.url ? ` (${entry.url})` : ""}`;
      if (/Content Security Policy|CSP/i.test(text)) cspErrors.push(text);
      else if (!/401|Unauthorized/i.test(text)) consoleErrors.push(text);
    }
  });
  return {
    consoleErrors,
    cspErrors,
    assertZeroErrors(context) {
      assert.deepEqual(cspErrors, [], `${context} 不得触发任何 CSP 报错`);
      assert.deepEqual(cdp.exceptions, [], `${context} 不得抛出未捕获运行时异常`);
      assert.deepEqual(consoleErrors, [], `${context} 不得输出控制台错误`);
    },
  };
}

async function openTrackedPage(browser, { injectDesktop = false, viewport = { width: 1366, height: 768 } } = {}) {
  const page = await browser.openIsolatedPage();
  const cdp = new CdpClient(page.pageWsUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: viewport.width <= 480,
  });
  if (injectDesktop) {
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.__ELVES_CLIENT__ = {
        open: () => Promise.resolve(),
        openPreview: () => Promise.resolve(),
        openExternal: () => Promise.resolve(),
        addProject: () => Promise.resolve(),
        recoverAuthentication: () => {
          window.nativeRenewals = (window.nativeRenewals || 0) + 1;
          return window.renewalGate || Promise.resolve();
        },
        getSystemTheme: () => "light",
      };`,
    });
  }
  const errors = attachErrorCollectors(cdp);
  return {
    page,
    cdp,
    errors,
    async close() {
      cdp.close();
      await page.close();
    },
  };
}

async function verifyComposerInputFocus(t, standalone) {
  const executable = await findHeadlessBrowserExecutable();
  if (!executable) {
    t.skip("本机未检测到可用无头 Chromium/Edge，跳过编辑器组字验证");
    return;
  }
  const mock = await startMockHarnessServer();
  const browser = await launchHeadlessBrowserProcess({ executablePath: executable, prefix: "elves-composer-ime-" });
  try {
    const ctx = await openTrackedPage(browser, { injectDesktop: true, viewport: standalone ? { width: 520, height: 520 } : { width: 1366, height: 768 } });
    const { cdp } = ctx;
    try {
      await cdp.navigateAndWaitLoad(`${mock.baseUrl}/${standalone ? "?sessionWindow=1#thread=th-e2e-1" : ""}`);
      await waitFor(
        cdp,
        `!!document.querySelector('#prompt.ProseMirror[contenteditable=true]') && document.hasFocus() &&
        !document.querySelector('[data-slot="elves-boot-overlay"]:not([aria-hidden="true"])')`,
        { label: "主编辑器就绪" },
      );
      assert.equal(await cdp.eval(`document.documentElement.dataset.sessionWindow === 'true'`), standalone);
      await cdp.clickSelector("#prompt");
      await waitFor(cdp, `document.activeElement?.id==='prompt'`);
      await cdp.send("Input.insertText", { text: "前文替换后文" });
      await waitFor(cdp, `document.querySelector('#prompt').textContent==='前文替换后文'`);
      await cdp.eval(`(() => {
        const text = document.createTreeWalker(document.querySelector('#prompt'), NodeFilter.SHOW_TEXT).nextNode();
        getSelection().setBaseAndExtent(text, 4, text, 2);
      })()`);
      await waitFor(cdp, `document.querySelector('#prompt').selectionStart===2 && document.querySelector('#prompt').selectionEnd===4`);
      const result = await cdp.eval(`(() => {
        const editor = document.querySelector('#prompt');
        window.dispatchEvent(new Event('blur'));
        editor.blur();
        const left = document.activeElement !== editor;
        getSelection().removeAllRanges();
        window.dispatchEvent(new Event('focus'));
        const selection = getSelection();
        return [left, document.activeElement === editor, selection.anchorOffset, selection.focusOffset, selection.toString()];
      })()`);
      assert.deepEqual(result, [true, true, 4, 2, "替换"]);
      await cdp.send("Input.imeSetComposition", { text: "pin", selectionStart: 3, selectionEnd: 3 });
      await waitFor(cdp, `document.querySelector('#prompt').textContent==='前文pin后文'`, { label: "拼音在原选区内显示" });
      await cdp.send("Input.insertText", { text: "拼" });
      await waitFor(cdp, `document.querySelector('#prompt').textContent==='前文拼后文'`);
      assert.equal(
        await cdp.eval(`(() => {
        const button = [...document.querySelectorAll('.composer button:enabled')].find(el => el.offsetWidth > 0);
        button.focus();
        window.dispatchEvent(new Event('blur'));
        window.dispatchEvent(new Event('focus'));
        return document.activeElement === button;
      })()`),
        true,
        "切回不得抢走其他控件的焦点",
      );
      ctx.errors.assertZeroErrors("编辑器恢复与中文组字");
    } finally {
      await ctx.close();
    }
  } finally {
    await browser.close();
    await mock.close();
  }
}

test("Windows 输入焦点：切回主会话后保留 ProseMirror 选区并原位组字", t => verifyComposerInputFocus(t, false));
test("Windows 输入焦点：切回窄屏独立会话后保留 ProseMirror 选区并原位组字", t => verifyComposerInputFocus(t, true));

test("Wave 4B 真实 Chromium 整壳 E2E：桌面直连、远程登录隔离、端到端主工作区流与独立预览页", async t => {
  const executable = await findHeadlessBrowserExecutable();
  if (!executable) {
    t.skip("本机未检测到可用无头 Chromium/Edge，跳过整壳 E2E 验证");
    return;
  }

  const mock = await startMockHarnessServer();
  const browser = await launchHeadlessBrowserProcess({
    executablePath: executable,
    prefix: "elves-workspace-root-e2e-",
  });

  try {
    await t.test("OPT-026：远程只读项目菜单禁止移除", async () => {
      mock.state.mode = "remote";
      mock.state.readOnly = true;
      const ctx = await openTrackedPage(browser);
      try {
        const { cdp } = ctx;
        await cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        await waitFor(cdp, `document.body.textContent.includes("Elves Alpha")`);
        // 按 LP-0182：设备级 readOnly === true 时不渲染项目行「更多操作」按钮，右键不提供可执行的移除项目入口
        const menuBtn = await cdp.eval(`document.querySelector('[aria-label="项目「Elves Alpha」更多操作"]')`);
        assert.equal(menuBtn, null, "LP-0182：远程只读模式不得渲染项目行更多操作按钮");
        const dispatched = await cdp.eval(`(() => {
          const row = [...document.querySelectorAll('[data-row-kind="project"]')].find(el => (el.textContent || "").includes("Elves Alpha"));
          if (!row) return { foundRow: false, foundTarget: false };
          const target = row.querySelector('[data-sidebar-row-key]') || row;
          target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 135, clientY: 180 }));
          return { foundRow: true, foundTarget: Boolean(row.querySelector('[data-sidebar-row-key]')) };
        })()`);
        assert.equal(dispatched.foundRow, true, "目标项目行「Elves Alpha」必须存在");
        assert.equal(dispatched.foundTarget, true, "目标项目行必须包含右键菜单事件承载节点 [data-sidebar-row-key]");
        await waitFor(cdp, `Array.from(document.querySelectorAll('[role="menuitem"]')).some(el => el.textContent.trim() === "移除项目")`, {
          label: "远程只读模式项目右键菜单渲染完成",
          mock,
        });
        const removeMenuState = await cdp.eval(`(() => {
          const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
          const removeItem = items.find(el => el.textContent.trim() === "移除项目");
          return {
            found: Boolean(removeItem),
            disabled: Boolean(removeItem && (removeItem.disabled || removeItem.getAttribute("aria-disabled") === "true")),
            enabledRemoveItem: items.some(el => el.textContent.trim() === "移除项目" && !el.disabled && el.getAttribute("aria-disabled") !== "true"),
          };
        })()`);
        assert.equal(removeMenuState.found, true, "项目右键菜单必须已真实弹出");
        assert.equal(removeMenuState.disabled, true, "远程只读模式下「移除项目」菜单项必须置灰禁用");
        assert.equal(removeMenuState.enabledRemoveItem, false, "远程只读模式严禁提供可点击的「移除项目」入口");
        assert.equal(mock.state.removeProjectCalls.length, 0);
      } finally {
        await ctx.close();
        mock.state.mode = "desktop";
        mock.state.readOnly = false;
      }
    });

    await t.test("OPT-026：项目右键移除后隐藏关联最近会话，保留已打开的正文与其他项目", async () => {
      const ctx = await openTrackedPage(browser, { injectDesktop: true });
      const { cdp } = ctx;
      const project = `document.querySelector('[aria-label="项目「Elves Alpha」更多操作"]')`;
      const other = `document.querySelector('[aria-label="项目「Elves Beta」更多操作"]')`;
      const menuItem = `Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => el.textContent.trim()==="移除项目")`;
      const dialog = `document.querySelector('[role="alertdialog"],[role="dialog"]')`;
      const button = label => `Array.from(${dialog}.querySelectorAll("button")).find(el=>el.textContent.trim()===${JSON.stringify(label)})`;
      const openRemoval = async () => {
        await cdp.eval(`${project}.parentElement.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:135,clientY:180}))`);
        await waitFor(cdp, `Boolean(${menuItem})`, { mock });
        await cdp.eval(`${menuItem}.click()`);
        await waitFor(
          cdp,
          `${dialog}?.innerText.includes("Elves Alpha") && ${dialog}.innerText.includes("最近会话") && ${dialog}.innerText.includes("不删除磁盘文件或会话历史")`,
          { mock },
        );
      };
      try {
        await cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        await waitFor(cdp, `Boolean(${project} && ${other})`, { mock });
        await cdp.eval(
          `Array.from(document.querySelectorAll('[data-workspace-sidebar="true"] span')).find(el=>el.textContent.trim()==="重构验收对话").click()`,
        );
        const conversationVisible = `document.getElementById("thread-title")?.textContent.includes("重构验收对话") &&
          document.querySelector('[data-role="conversation-pane"]')?.textContent.includes("已完成 React 19 生产切流")`;
        await waitFor(cdp, conversationVisible);
        await openRemoval();
        await cdp.eval(`${button("取消")}.click()`);
        await waitFor(cdp, `!${dialog} && !(${menuItem})`);
        assert.equal(mock.state.removeProjectCalls.length, 0);
        await openRemoval();
        mock.state.rejectProjectRemoval = true;
        await cdp.eval(`${button("移除")}.click()`);
        await waitFor(cdp, `document.body.innerText.includes("没有移除项目的权限") && !!${project} && !!${dialog}`, { mock });
        mock.state.rejectProjectRemoval = false;
        await cdp.eval(`${button("移除")}.click()`);
        await waitFor(cdp, `!${dialog} && !${project} && !!${other}`, { mock });
        assert.deepEqual(mock.state.removeProjectCalls, [{ projectId: "elves-project-e2e-alpha" }, { projectId: "elves-project-e2e-alpha" }]);
        assert.ok(await cdp.eval(conversationVisible));
        const recentHidden = `document.querySelector('[aria-label="最近会话列表"]')?.innerText.includes("安全审计记录")
          && !document.querySelector('[data-workspace-sidebar="true"]').innerText.includes("重构验收对话")`;
        await cdp.clickSelector('button[aria-label="切换到最近会话"]');
        await waitFor(cdp, recentHidden, { mock });
        await cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        await waitFor(cdp, `!!${other} || !!document.querySelector('[aria-label="最近会话列表"]')`);
        if (await cdp.eval(`!!${other}`)) await cdp.clickSelector('button[aria-label="切换到最近会话"]');
        await waitFor(cdp, recentHidden, { mock });
        mock.state.removedProjectIds = [];
        mock.pushEvent({ method: "remote/sidebarChanged" });
        await waitFor(cdp, `document.querySelector('[aria-label="最近会话列表"]')?.innerText.includes("重构验收对话")`);
        await cdp.eval(
          `Array.from(document.querySelectorAll('[data-workspace-sidebar="true"] span')).find(el=>el.textContent.trim()==="重构验收对话").click()`,
        );
        await waitFor(cdp, conversationVisible);
      } finally {
        await ctx.close();
        mock.state.rejectProjectRemoval = false;
        mock.state.removedProjectIds = [];
        mock.state.removeProjectCalls = [];
      }
    });

    await t.test("OPT-026：手机长按移除后，另一页面的新会话解除项目选择并保留草稿", async () => {
      mock.state.mode = "remote";
      const desktop = await openTrackedPage(browser);
      const mobile = await openTrackedPage(browser, { viewport: { width: 390, height: 844 } });
      const project = 'button[aria-label="项目「Elves Alpha」更多操作"]';
      const name = `document.querySelector('${project}')?.parentElement.querySelector("span.truncate")`;
      const menu = label => `Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => el.textContent.trim()===${JSON.stringify(label)})`;
      const editor = '[data-role="prosemirror-host"].ProseMirror';
      const selected = `document.querySelector('[data-role="new-chat-project-control"]')?.dataset.selected`;
      const { cdp } = mobile;
      try {
        await desktop.cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        await waitFor(desktop.cdp, `!!${name}`);
        await desktop.cdp.eval(`document.querySelector('${project}').click()`);
        await waitFor(desktop.cdp, `!!${menu("在此项目新建会话")}`);
        await desktop.cdp.eval(`${menu("在此项目新建会话")}.click()`);
        await waitFor(desktop.cdp, `${selected} === "true"`);
        await desktop.cdp.clickSelector(editor);
        await desktop.cdp.send("Input.insertText", { text: "保留这份草稿" });
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
        await cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        await waitFor(cdp, `!!document.querySelector('[data-action="toggle-sidebar"]')`);
        await cdp.clickSelector('[data-action="toggle-sidebar"]');
        await waitFor(cdp, `(${name})?.getBoundingClientRect().left > 0`);
        const point = await cdp.eval(`(() => {const r=(${name}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
        await waitFor(cdp, `!!${menu("移除项目")}`, { mock });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await cdp.eval(`${menu("移除项目")}.click()`);
        const confirm = `Array.from(document.querySelectorAll('[role="dialog"] button,[role="alertdialog"] button')).find(el=>el.textContent.trim()==="移除")`;
        await waitFor(cdp, `!!${confirm}`);
        await cdp.eval(`${confirm}.click()`);
        await waitFor(
          desktop.cdp,
          `!document.querySelector('${project}') && !${selected} && document.querySelector('${editor}')?.innerText.includes("保留这份草稿")`,
          { mock },
        );
        assert.deepEqual(mock.state.removeProjectCalls, [{ projectId: "elves-project-e2e-alpha" }]);
      } finally {
        await mobile.close();
        await desktop.close();
        mock.state.mode = "desktop";
        mock.state.removedProjectIds = [];
        mock.state.removeProjectCalls = [];
      }
    });

    for (const backend of ["antigravity", "claude", "codex"]) {
      await t.test(`UI-011 ${backend}：上下文圆环跟随会话快照及压缩后的用量事件`, async () => {
        const threadId = "th-e2e-1";
        const original = mock.state.threads[threadId];
        const other = mock.state.threads["th-e2e-2"];
        const displayed = mock.state.displayedInstances;
        mock.state.displayedInstances = { ...displayed, "antigravity:local": true };
        const usage = n => ({ modelContextWindow: 200000, last: n == null ? null : { totalTokens: n }, total: { totalTokens: 450000 } });
        mock.state.contextProbe = true;
        mock.state.metricsReads.length = 0;
        mock.state.threads["th-e2e-2"] = { ...other, tokenUsage: usage(120000) };
        mock.state.threads[threadId] = { ...original, backend, instanceId: `${backend}:local`, tokenUsage: usage(18420) };
        const ctx = await openTrackedPage(browser, { injectDesktop: true });
        const { cdp } = ctx;
        const ring = `document.querySelector('[data-role="context-usage-ring"]')`;
        const expectRing = (percent, tokens) =>
          waitFor(cdp, `${ring}?.dataset.usagePercent === "${percent}" && ${ring}.ariaLabel.includes("${tokens}")`, {
            label: `${backend} ${percent} ${tokens}`,
            mock,
          });
        const push = (method, params) => mock.pushEvent({ method, params: { threadId, ...params } });
        try {
          await cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
          await waitFor(cdp, `document.body.innerText.includes("重构验收对话")`);
          await cdp.eval(
            `Array.from(document.querySelectorAll('[data-workspace-sidebar="true"] span')).find(el => el.textContent.trim() === "重构验收对话").click()`,
          );
          await expectRing(9, "18,420");
          const compact = { turnId: "turn-compact", item: { type: "contextCompaction", id: "compact" } };
          push("turn/started", { turn: { id: compact.turnId, status: "inProgress" } });
          push("item/started", compact);
          if (backend === "antigravity") {
            // 初读、执行开始、执行中增量采集；后台仅从本会话的转录发现自动压缩。
            const until = Date.now() + 6000;
            while (mock.state.metricsReads.length < 3 && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50));
            assert.ok(mock.state.metricsReads.length >= 3, "执行中须继续读取统计");
            assert.ok(mock.state.metricsReads.every(r => r.threadId === threadId && r.instanceId === `${backend}:local` && r.backend === backend));
          }
          push("item/completed", compact);
          push("thread/tokenUsage/updated", { tokenUsage: usage(null) });
          await expectRing("unknown", "暂无上下文用量");
          push("thread/tokenUsage/updated", { tokenUsage: usage(4000) });
          await expectRing(2, "4,000");
          await cdp.clickSelector('[data-role="context-usage-ring"]');
          const popover = `document.querySelector('[data-role="context-usage-popover"]')`;
          await waitFor(cdp, `${popover}?.innerText.includes("4k")`);
          push("thread/tokenUsage/updated", { tokenUsage: usage(3700) });
          await expectRing(2, "3,700");
          await waitFor(cdp, `${popover}?.innerText.includes("3.7k")`);
          await cdp.clickSelector('[data-role="context-usage-ring"]');
          push("thread/tokenUsage/updated", { threadId: "th-e2e-2", tokenUsage: usage(120000) });
          push("item/completed", compact);
          push("turn/completed", { turn: { id: compact.turnId, status: "completed" } });
          await waitFor(cdp, `!document.querySelector('[data-role="context-usage-popover"]')`);
          await expectRing(2, "3,700");
          push("thread/tokenUsage/updated", { tokenUsage: usage(0) });
          await expectRing(0, "0 / 200,000");
          push("thread/tokenUsage/updated", { tokenUsage: null });
          await expectRing("unknown", "暂无上下文用量");
          await cdp.eval(
            `Array.from(document.querySelectorAll('[data-workspace-sidebar="true"] span')).find(el => el.textContent.trim() === "安全审计记录").click()`,
          );
          await expectRing(60, "120,000");
          mock.state.threads[threadId].tokenUsage = usage(3700);
          await cdp.eval(
            `Array.from(document.querySelectorAll('[data-workspace-sidebar="true"] span')).find(el => el.textContent.trim() === "重构验收对话").click()`,
          );
          await expectRing(2, "3,700");
        } finally {
          await ctx.close();
          mock.state.threads[threadId] = original;
          mock.state.threads["th-e2e-2"] = other;
          mock.state.displayedInstances = displayed;
          mock.state.contextProbe = false;
        }
      });
    }
    await t.test("API 模型：保存后同一会话立即更新，实例广播不覆盖已选项或恢复隐藏模型", async () => {
      mock.state.apiModels = [
        { model: "gpt-test", displayName: "Old" },
        { model: "hidden-test", displayName: "Hidden", hiddenByInstance: true },
      ];
      const ctx = await openTrackedPage(browser, { injectDesktop: true });
      const { cdp } = ctx;
      const trigger = '[data-role="composer-model-effort-trigger"]';
      const menu = '[data-role="composer-model-effort-menu"]';
      const button = text => `Array.from(document.querySelectorAll("button")).find(b => b.textContent.trim() === ${JSON.stringify(text)})`;
      const fill = async (label, value) => {
        const selector = `input[aria-label="${label}"]`;
        await waitFor(cdp, `Boolean(document.querySelector('${selector}'))`, { label, mock });
        await cdp.eval(`document.querySelector('${selector}').select()`);
        await cdp.send("Input.insertText", { text: value });
      };
      try {
        await cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        await waitFor(cdp, `document.querySelector('${trigger}')?.textContent.includes("Old")`, { label: "初始目录", mock });
        await cdp.clickSelector('[data-nav-route="settings"]');
        await waitFor(cdp, `Boolean(${button("会话实例")})`);
        await cdp.eval(`(${button("会话实例")}).click()`);
        await waitFor(cdp, `Boolean(document.querySelector('[aria-label="打开 API 设置"]:enabled'))`, { label: "本机 API 设置", mock });
        await cdp.clickSelector('[aria-label="打开 API 设置"]');
        await fill("第 1 行菜单显示名", "Renamed");
        await cdp.eval(`(${button("手动添加")}).click()`);
        await fill("第 3 行实际请求模型", "added-test");
        const readsBeforeSave = mock.state.modelReads.length;
        mock.state.rejectApiSave = true;
        await cdp.clickSelector('section[aria-label="API 设置"] button[type="submit"]');
        await waitFor(cdp, `document.body.innerText.includes("实例版本已变化")`, { label: "冲突时保留编辑内容", mock });
        assert.equal(mock.state.modelReads.length, readsBeforeSave);
        mock.state.rejectApiSave = false;
        await cdp.clickSelector('section[aria-label="API 设置"] button[type="submit"]');
        await waitFor(cdp, `Boolean(document.querySelector('button[aria-label="显示模型"]:enabled'))`, { label: "保存后回到会话实例", mock });
        assert.equal(mock.state.apiModels[2]?.model, "added-test");
        await cdp.clickSelector('button[aria-label="显示模型"]');
        const checked = `Array.from(document.querySelectorAll('[aria-label="可选模型列表"] [role="menuitemcheckbox"]')).map(item => item.getAttribute("aria-checked"))`;
        await waitFor(cdp, `(${checked}).length === 3`, { label: "设置已读取新增模型", mock });
        assert.deepEqual(await cdp.eval(checked), ["true", "false", "true"]);
        await cdp.clickSelector('button[aria-label="显示模型"]');
        await cdp.clickSelector('[data-nav-route="sessions"]');
        await waitFor(cdp, `document.querySelector('${trigger}')?.textContent.includes("Renamed")`, { label: "未点全部显示，当前模型已改名", mock });
        await cdp.clickSelector(trigger);
        await waitFor(cdp, `document.querySelector('${menu}')?.textContent.includes("added-test")`, { label: "新增项可选", mock });
        assert.doesNotMatch(await cdp.eval(`document.querySelector('${menu}').textContent`), /Hidden/);
        await cdp.eval(`Array.from(document.querySelectorAll('${menu} button')).find(b => b.textContent.includes("added-test")).click()`);
        await waitFor(cdp, `document.querySelector('${trigger}')?.textContent.includes("added-test")`);
        mock.state.apiModels[2].displayName = "Updated";
        mock.pushEvent({
          method: "remote/settingsChanged",
          params: { kind: "instance", instanceId: "codex:local", modelCatalogChanged: true, instanceRevision: 2 },
        });
        await waitFor(cdp, `document.querySelector('${trigger}')?.textContent.includes("Updated")`, { label: "其他页面保存后仍选择同一个模型", mock });
        assert.ok(mock.state.modelReads.some(row => row.instanceId === "codex:local" && row.forceReload && row.includeAvailable));
        mock.state.sharedEpoch = "shared-restarted";
        mock.state.apiModels[2].displayName = "Restarted";
        mock.pushEvent({ method: "remote/settingsChanged", params: { kind: "preferences" } });
        await waitFor(cdp, `document.querySelector('${trigger}')?.textContent.includes("Restarted")`, { label: "同授权服务换代后不复用旧目录", mock });
      } finally {
        await ctx.close();
        mock.state.sharedEpoch = "shared-e2e";
        mock.state.apiModels = null;
        mock.state.rejectApiSave = false;
        mock.state.modelReads = [];
      }
    });

    await t.test("API 模型：非当前 Claude 实例按需刷新，保留已有会话的隐藏及已移除模型", async () => {
      mock.state.claudeModels = [
        { model: "default-test", displayName: "Default" },
        { model: "selected[1m]", displayName: "Selected" },
      ];
      const thread = mock.state.threads["th-e2e-2"];
      thread.model = "selected[1m]";
      const ctx = await openTrackedPage(browser, { injectDesktop: true });
      const { cdp } = ctx;
      const trigger = '[data-role="composer-model-effort-trigger"]';
      const currentIs = name => `document.querySelector('${trigger}')?.textContent.includes(${JSON.stringify(name)})`;
      const selectThread = async title => {
        await cdp.eval(
          `Array.from(document.querySelectorAll('[data-workspace-sidebar="true"] span')).find(el => el.textContent.trim() === ${JSON.stringify(title)}).click()`,
        );
        await waitFor(cdp, `document.getElementById("thread-title")?.textContent.includes(${JSON.stringify(title)})`, { label: title, mock });
      };
      const changed = (instanceId, modelCatalogChanged) =>
        mock.pushEvent({
          method: "remote/settingsChanged",
          params: { kind: "instance", instanceId, modelCatalogChanged },
        });
      try {
        await cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        await waitFor(cdp, `document.body.textContent.includes("安全审计记录") && ${currentIs("GPT-5.4")}`);
        await selectThread("安全审计记录");
        await waitFor(cdp, currentIs("Selected"), { label: "已有会话优先使用实际模型", mock });
        await selectThread("重构验收对话");
        await waitFor(cdp, currentIs("GPT-5.4"));
        mock.state.modelReads = [];
        mock.state.claudeModels[1] = { model: "selected[1m]", displayName: "Kept", hiddenByInstance: true };
        mock.state.claudeModels.push({ model: "new-test", displayName: "Visible" });
        changed("claude:local", true);
        changed("codex:local", false);
        mock.pushEvent({
          method: "remote/settingsChanged",
          params: { kind: "instance", instanceId: "codex:local", modelCatalogChanged: true, epoch: "stale-epoch" },
        });
        mock.state.apiModels = [{ model: "gpt-5.4", displayName: "Confirmed" }];
        changed("codex:local", true);
        await waitFor(cdp, currentIs("Confirmed"), { label: "本实例只有影响目录的通知触发刷新", mock });
        assert.deepEqual(
          mock.state.modelReads.map(row => row.instanceId),
          ["codex:local"],
        );
        mock.state.modelReads = [];
        await selectThread("安全审计记录");
        await waitFor(cdp, currentIs("Kept"), { label: "被隐藏的当前模型不自动切换", mock });
        assert.deepEqual(
          mock.state.modelReads.map(row => [row.instanceId, row.forceReload]),
          [["claude:local", true]],
        );
        await cdp.clickSelector(trigger);
        const group = '[data-role="model-options-group"]';
        await waitFor(cdp, `document.querySelector('${group}')?.innerText.includes("Visible")`);
        assert.match(await cdp.eval(`document.querySelector('${group} [aria-checked="true"]:disabled')?.textContent`), /Kept|selected\[1m\]/);
        mock.state.claudeModels.splice(1, 1);
        mock.state.claudeModels[1].displayName = "After removal";
        changed("claude:local", true);
        await waitFor(cdp, `document.querySelector('${group}')?.innerText.includes("After removal")`, { label: "打开的菜单同步替换", mock });
        assert.equal(await cdp.eval(currentIs("selected[1m]")), true);
      } finally {
        await ctx.close();
        delete thread.model;
        mock.state.apiModels = null;
        mock.state.claudeModels = null;
        mock.state.modelReads = [];
      }
    });

    await t.test("Harness 连接：首次等待真实握手，HTTP 繁忙不掉线，持续断流才断开并自动恢复", async () => {
      const ctx = await openTrackedPage(browser, { injectDesktop: true });
      const { cdp } = ctx;
      const button = `document.querySelector('#connection-state')`;
      const latency = `${button}?.textContent.includes("ms")`;
      let release;
      mock.state.wsGate = new Promise(resolve => {
        release = resolve;
      });
      try {
        await cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        await waitFor(cdp, `Boolean(${button} && document.querySelector('[aria-label="项目「Elves Alpha」更多操作"]'))`, { mock });
        assert.equal(await cdp.eval(`${button}.textContent.trim()`), "连接中…");
        release();
        await waitFor(cdp, latency, { mock });
        mock.state.sessionBusy = true;
        await cdp.eval(`${button}.click()`);
        await waitFor(cdp, `${button}.dataset.probing === "false"`, { mock });
        assert.ok(mock.state.failedProbes > 0);
        assert.equal(await cdp.eval(latency), true);
        mock.state.sessionBusy = false;
        mock.state.wsGate = new Promise(resolve => {
          release = resolve;
        });
        for (const client of mock.wsClients) client.close();
        await waitFor(cdp, `${button}.textContent.includes("重连中")`, { mock });
        await cdp.eval(`${button}.click()`);
        await waitFor(cdp, `${button}.dataset.probing === "false"`, { mock });
        assert.equal(await cdp.eval(`${button}.textContent.trim()`), "重连中…");
        await waitFor(cdp, `${button}.textContent.includes("连接中断")`, { mock });
        release();
        await waitFor(cdp, latency, { mock });
        assert.deepEqual(cdp.exceptions, []);
      } finally {
        release();
        mock.state.wsGate = null;
        mock.state.sessionBusy = false;
        await ctx.close();
      }
    });

    for (const direct of [false, true]) {
      await t.test(`Harness 恢复：${direct ? "直连" : "共享"}流单会话补读，同身份续签保留编辑器和草稿`, async () => {
        const ctx = await openTrackedPage(browser, { injectDesktop: true });
        const { cdp } = ctx;
        const editor = '[data-role="prosemirror-host"][contenteditable="true"]';
        const threadId = "th-e2e-1";
        const original = mock.state.threads[threadId];
        mock.state.threads[threadId] = { ...original, tokenUsage: { modelContextWindow: 200000, last: { totalTokens: 20000 } } };
        try {
          if (direct) await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "window.SharedWorker = undefined;" });
          await cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
          await waitFor(cdp, `document.body.innerText.includes("重构验收对话") && document.querySelector("#connection-state")?.textContent.includes("ms")`, {
            mock,
          });
          await cdp.eval(
            `Array.from(document.querySelectorAll('[data-workspace-sidebar="true"] span')).find(el => el.textContent.trim() === "重构验收对话").click()`,
          );
          await waitFor(
            cdp,
            `document.querySelector('[data-role="context-usage-ring"]')?.dataset.usagePercent === "10" && !!document.querySelector('${editor}')`,
            { mock },
          );
          await cdp.clickSelector(editor);
          await cdp.send("Input.insertText", { text: "同身份续签草稿" });
          await waitFor(cdp, `document.querySelector('${editor}').textContent.includes("同身份续签草稿")`, { mock });
          await cdp.eval(
            `window.originalEditor = document.querySelector('${editor}'); window.renewalGate = new Promise(resolve => window.finishRenewal = resolve); void 0`,
          );
          mock.state.threads[threadId] = { ...original, tokenUsage: { modelContextWindow: 200000, last: { totalTokens: 76000 } } };
          mock.pushEvent({ method: "remote/resync", params: { threadId } });
          await waitFor(cdp, `document.querySelector('[data-role="context-usage-ring"]')?.dataset.usagePercent === "38"`, { mock });
          mock.pushEvent({ method: "remote/unauthorized" });
          await waitFor(cdp, `window.nativeRenewals === 1`, { mock });
          assert.equal(await cdp.eval("window.originalEditor.isConnected"), true);
          assert.equal(await cdp.eval(`window.originalEditor.textContent.includes("同身份续签草稿")`), true);
          mock.state.threads[threadId] = { ...original, tokenUsage: { modelContextWindow: 200000, last: { totalTokens: 84000 } } };
          await cdp.eval("window.finishRenewal()");
          await waitFor(cdp, `document.querySelector('[data-role="context-usage-ring"]')?.dataset.usagePercent === "42"`, { mock });
          await waitFor(cdp, `document.querySelector("#connection-state")?.textContent.includes("ms")`, { mock });
          assert.deepEqual(
            await cdp.eval(`({
            mounted: window.originalEditor.isConnected,
            same: window.originalEditor === document.querySelector('[data-role="prosemirror-host"]'),
            draft: document.querySelector('[data-role="prosemirror-host"]')?.textContent.includes("同身份续签草稿"),
            renewals: window.nativeRenewals
          })`),
            { mounted: true, same: true, draft: true, renewals: 1 },
          );
          assert.deepEqual(cdp.exceptions, []);
        } finally {
          mock.state.threads[threadId] = original;
          await ctx.close();
        }
      });
    }

    await t.test("只安装 AGY：未启用时可读设置，启用后回环离线仍向 AGY 创建会话", async () => {
      mock.state.agyOnly = true;
      mock.state.displayedInstances = {};
      const ctx = await openTrackedPage(browser, { injectDesktop: true });
      const { cdp } = ctx;
      try {
        await cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        const latency = `document.querySelector('button[aria-label*="连接往返延迟"]')?.ariaLabel?.includes("ms")`;
        await waitFor(cdp, latency, { label: "Codex 未安装不影响 Harness 探活", mock });
        await cdp.clickSelector('[data-nav-route="settings"]');
        const instancesTab = `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === "会话实例")`;
        await waitFor(cdp, `Boolean(${instancesTab})`);
        await cdp.eval(`(${instancesTab}).click()`);
        const toggle = '[role="switch"][aria-label*="显示此实例"]';
        await waitFor(
          cdp,
          `document.querySelector('[data-testid="settings-section-instances"]')?.innerText.includes("Antigravity 本机") && ["false", "mixed"].includes(document.querySelector('${toggle}')?.getAttribute("aria-checked") || "")`,
          { label: "AGY 默认关闭且可手动启用", mock },
        );
        assert.deepEqual(mock.state.sidebarInstances, []);
        await cdp.clickSelector(toggle);
        await waitFor(cdp, `document.querySelector('${toggle}')?.getAttribute("aria-checked") === "true"`, { label: "启用 AGY", mock });
        await cdp.clickSelector('[data-nav-route="sessions"]');
        await waitFor(cdp, `document.querySelector('[aria-label="会话实例"]')?.textContent.includes("Antigravity")`, { label: "新会话使用已启用的 AGY", mock });
        const clients = [...mock.wsClients];
        assert.ok(clients.length > 0);
        mock.pushEvent({ method: "remote/disconnected", params: { serviceConnected: false } });
        await cdp.eval(`Object.defineProperty(navigator, "onLine", { value: false }); window.dispatchEvent(new Event("offline"))`);
        await new Promise(resolve => setTimeout(resolve, 6500));
        assert.equal(await cdp.eval(latency), true);
        assert.ok(
          clients.every(client => mock.wsClients.has(client)),
          "回环可达时不能拆掉已建立的 WebSocket",
        );
        assert.deepEqual(mock.state.sidebarInstances, ["antigravity:local"]);
        await cdp.clickSelector('[data-role="prosemirror-host"].ProseMirror');
        await cdp.send("Input.insertText", { text: "local AGY" });
        await waitFor(cdp, `document.querySelector('[data-role="composer-send-button"]')?.disabled === false`);
        await cdp.clickSelector('[data-role="composer-send-button"]');
        await waitFor(cdp, `performance.getEntriesByType("resource").some(entry => entry.name.endsWith("/api/action/create"))`, {
          label: "发出新会话请求",
          mock,
        });
        assert.deepEqual(
          mock.state.createCalls.map(({ backend, instanceId }) => [backend, instanceId]),
          [["antigravity", "antigravity:local"]],
        );
      } finally {
        await ctx.close();
        mock.state.agyOnly = false;
        mock.state.displayedInstances = { "codex:local": true, "claude:local": true };
      }
    });
    // -------------------------------------------------------------------------
    // 场景 1：桌面本机直连（无远程登录页）× PC 1366×768 / 手机 390×844 × 浅/深主题 + 自定义背景图
    // -------------------------------------------------------------------------
    await t.test("1. 桌面本机直连：无登录页、52px 主导航、PC/手机与浅/深主题及自定义背景图 0 报错", async () => {
      mock.state.mode = "desktop";
      mock.state.authenticated = true;
      const ctx = await openTrackedPage(browser, { injectDesktop: true, viewport: { width: 1366, height: 768 } });
      try {
        await ctx.cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-slot="elves-workspace-app"]'))`, { label: "挂载 WorkspaceRootApp" });

        const desktopInfo = await ctx.cdp.eval(`(() => {
          const nav = document.querySelector('[data-main-navigation="true"]');
          const navRect = nav ? nav.getBoundingClientRect() : null;
          const routes = Array.from(document.querySelectorAll('[data-main-navigation="true"] [data-nav-route]')).map(el => el.getAttribute("data-nav-route"));
          const loginEl = document.querySelector('[data-slot="elves-login-root"]');
          const logoutBtn = document.querySelector('[aria-label="退出登录"]');
          return {
            hasLogin: Boolean(loginEl),
            navWidth: navRect ? Math.round(navRect.width) : 0,
            routes,
            hasLogout: Boolean(logoutBtn),
          };
        })()`);

        assert.equal(desktopInfo.hasLogin, false, "桌面本机端绝不显示远程登录页");
        assert.equal(desktopInfo.navWidth, 52, "桌面端左侧主导航固定宽 52px");
        assert.deepEqual(desktopInfo.routes, ["sessions", "remote-access", "settings"]);
        assert.equal(desktopInfo.hasLogout, false, "桌面本机端不显示退出登录按钮");

        // 选中一条真实项目会话以便同时验证对话正文、桌面会话主菜单与手机端全屏阅读器覆盖层
        await waitFor(
          ctx.cdp,
          `Array.from(document.querySelectorAll('[data-workspace-sidebar="true"] span')).some(el => el.textContent?.trim() === "重构验收对话")`,
          { label: "侧栏会话列表就绪" },
        );
        await ctx.cdp.eval(
          `Array.from(document.querySelectorAll('[data-workspace-sidebar="true"] span')).find(el => el.textContent?.trim() === "重构验收对话")?.click()`,
        );
        await waitFor(ctx.cdp, `document.getElementById("thread-title")?.textContent?.includes("重构验收对话")`, { label: "打开已选会话" });

        // 验证真实启动背景预设与布局几何（防止遗留命令式 .remote-background-layer 把顶栏和正文挤出视口）
        const bgCheck = await ctx.cdp.eval(`(() => {
          document.documentElement.dataset.theme = "dark";
          document.documentElement.style.colorScheme = "dark";
          const img = document.getElementById("remote-background");
          const appBg = getComputedStyle(document.querySelector('[data-slot="elves-workspace-app"]')).backgroundColor;
          const headerRect = document.querySelector(".conversation-header")?.getBoundingClientRect();
          const paneRect = document.querySelector(".conversation-pane")?.getBoundingClientRect();
          const sidebarFirst = document.querySelector("#session-sidebar")?.firstElementChild?.getBoundingClientRect();
          const legacyLayers = document.querySelectorAll("img.remote-background-layer").length;
          return {
            theme: document.documentElement.dataset.theme,
            hasBg: document.documentElement.dataset.hasBackground,
            imgHidden: img?.hidden,
            imgSrc: img?.getAttribute("src") || "",
            appBg,
            legacyLayers,
            headerTop: Math.round(headerRect?.top ?? -1),
            paneHeight: Math.round(paneRect?.height ?? 0),
            sidebarFirstTop: Math.round(sidebarFirst?.top ?? -1),
          };
        })()`);
        assert.equal(bgCheck.theme, "dark");
        assert.equal(bgCheck.hasBg, "true", "默认内置背景应经真实 syncRemoteBackground 生效");
        assert.equal(bgCheck.imgHidden, false);
        assert.ok(bgCheck.imgSrc.includes("/backgrounds/"), `顶层背景图应指向内置背景资源，实际为: ${bgCheck.imgSrc}`);
        assert.equal(bgCheck.appBg, "rgba(0, 0, 0, 0)", "启用背景图后主工作区容器应透明以透出底图");
        assert.equal(bgCheck.legacyLayers, 0, "桌面端容器内不得存在遗留 img.remote-background-layer");
        assert.ok(bgCheck.headerTop >= 0 && bgCheck.headerTop < 40, `会话顶栏应位于顶部而非被挤到底部，实际 top=${bgCheck.headerTop}`);
        assert.ok(bgCheck.paneHeight > 400, `会话正文区应占据主内容高度，实际 height=${bgCheck.paneHeight}`);
        assert.ok(bgCheck.sidebarFirstTop >= 0 && bgCheck.sidebarFirstTop < 40, `侧边栏内容应贴顶排布，实际 top=${bgCheck.sidebarFirstTop}`);

        // 验证通用菜单 65% / 35% 水平展开方向及动态重算（含模型菜单与侧栏筛选菜单）
        const modelBtnExists = await ctx.cdp.eval(`Boolean(document.querySelector('#model-button'))`);
        if (modelBtnExists) {
          await ctx.cdp.clickSelector("#model-button");
          await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-role="composer-model-effort-menu"]'))`, { label: "打开模型菜单" });
          const modelMenuAlign = await ctx.cdp.eval(`(() => {
            const btn = document.querySelector("#model-button");
            const popup = document.querySelector('[data-role="composer-model-effort-menu"]');
            const positioner = popup?.parentElement;
            const rect = btn?.getBoundingClientRect();
            const vv = window.visualViewport;
            const viewLeft = vv ? vv.offsetLeft : 0;
            const viewWidth = vv ? vv.width : window.innerWidth;
            const centerX = rect ? (rect.left + rect.right) / 2 : 0;
            const expectedAlign = centerX < viewLeft + viewWidth * 0.65 ? "start" : "end";
            return { align: positioner?.getAttribute("data-align") || "", expectedAlign, centerX: Math.round(centerX), boundary: Math.round(viewLeft + viewWidth * 0.65) };
          })()`);
          assert.equal(
            modelMenuAlign.align,
            modelMenuAlign.expectedAlign,
            `模型菜单应遵循 65%/35% 水平展开方向（centerX=${modelMenuAlign.centerX}, boundary=${modelMenuAlign.boundary}）`,
          );
          await ctx.cdp.clickSelector("#model-button");
          await waitFor(ctx.cdp, `!document.querySelector('[data-role="composer-model-effort-menu"]')`, { label: "关闭模型菜单" });
        }

        // 桌面端打开顶栏会话菜单，验证基线 SideSessionMenu 控件底色（var(--control-bg)，UIP-0318）、480px 限高（UIP-0319）、300px/12px 定位与 PC 常驻不自动收起逻辑
        await ctx.cdp.clickSelector("#open-session-tools");
        await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-side-session-menu-panel="true"]'))`, { label: "打开桌面会话主菜单" });
        await new Promise(r => setTimeout(r, 80));
        const desktopSideMenu = await ctx.cdp.eval(`(() => {
          const panel = document.querySelector('[data-side-session-menu-panel="true"]');
          const conv = document.querySelector(".conversation");
          const header = document.querySelector(".conversation-header");
          const pr = panel?.getBoundingClientRect();
          const cr = conv?.getBoundingClientRect();
          const hr = header?.getBoundingClientRect();
          const panelStyle = panel ? getComputedStyle(panel) : null;
          const panelBg = panelStyle?.backgroundColor ?? "";
          const probe = document.createElement("div");
          probe.style.backgroundColor = "var(--control-bg, var(--side))";
          document.body.appendChild(probe);
          const controlBg = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return {
            width: Math.round(pr?.width ?? 0),
            rightGap: pr && cr ? Math.round(cr.right - pr.right) : -1,
            topGap: pr && hr ? Math.round(pr.top - hr.bottom) : -1,
            panelBg,
            controlBg,
            maxHeight: panelStyle?.maxHeight ?? "",
            overflowY: panelStyle?.overflowY ?? "",
            hasChanges: Boolean(panel?.querySelector('[data-menu-key="changes"]')),
            hasFiles: Boolean(panel?.querySelector('[data-menu-key="files"]')),
            hasDesktopRecordsRow: Boolean(panel?.querySelector('[data-menu-key="records"]')),
            hasSubagentsSection: Boolean(panel?.querySelector('section[aria-label="子智能体"]')),
            hasSideSection: Boolean(panel?.querySelector('section[aria-label="侧边会话"]')),
            hasCreateSideBtn: Boolean(panel?.querySelector('button[aria-label="新建侧边会话"]')),
          };
        })()`);
        assert.equal(desktopSideMenu.width, 300, `桌面端会话主菜单默认宽 300px，实际=${desktopSideMenu.width}`);
        assert.ok(Math.abs(desktopSideMenu.rightGap - 12) <= 2, `会话主菜单右边缘应距主会话右边缘 12px，实际=${desktopSideMenu.rightGap}`);
        assert.ok(Math.abs(desktopSideMenu.topGap - 12) <= 2, `会话主菜单顶部应距标题栏底边 12px，实际=${desktopSideMenu.topGap}`);
        assert.equal(
          desktopSideMenu.panelBg,
          desktopSideMenu.controlBg,
          `会话主菜单背景色应与控件表面 var(--control-bg) 一致（UIP-0318，controlBg=${desktopSideMenu.controlBg}），实际=${desktopSideMenu.panelBg}`,
        );
        assert.equal(desktopSideMenu.maxHeight, "480px", `会话主菜单弹层 max-height 应为 480px（UIP-0319），实际=${desktopSideMenu.maxHeight}`);
        assert.equal(desktopSideMenu.overflowY, "auto", `会话主菜单弹层 overflow-y 应为 auto（UIP-0319），实际=${desktopSideMenu.overflowY}`);
        assert.equal(desktopSideMenu.hasChanges, true);
        assert.equal(desktopSideMenu.hasFiles, true);
        assert.equal(desktopSideMenu.hasDesktopRecordsRow, false, "桌面端会话菜单顶部不展示手机专用后台任务行");
        assert.equal(desktopSideMenu.hasSubagentsSection, true);
        assert.equal(desktopSideMenu.hasSideSection, true);
        assert.equal(desktopSideMenu.hasCreateSideBtn, true);
        // PC 点击菜单项「文件」与正文区空白后，常驻会话菜单必须保持展开（仅再次点击四宫格图标才关闭）
        // 桌面端核验：主会话顶栏 #open-sidebar 汉堡开关可见且无悬浮分栏图标，深色主题 --permission-elevated-color 生效
        const desktopSidebarAndTokenCheck = await ctx.cdp.eval(`(() => {
          const openBtn = document.querySelector(".conversation-header #open-sidebar");
          const openRect = openBtn?.getBoundingClientRect();
          const floater = document.querySelector('[data-slot="sidebar-toggle-floater"]');
          const elevatedDark = getComputedStyle(document.documentElement).getPropertyValue("--permission-elevated-color").trim();
          return {
            hasOpenSidebarInHeader: Boolean(openBtn && openRect && openRect.width >= 30 && openRect.height >= 30),
            hasFloater: Boolean(floater),
            elevatedDark,
          };
        })()`);
        assert.equal(desktopSidebarAndTokenCheck.hasOpenSidebarInHeader, true, "桌面端主会话顶栏最左必须渲染 #open-sidebar 按钮");
        assert.equal(desktopSidebarAndTokenCheck.hasFloater, false, "桌面端不得再渲染悬浮分栏图标 sidebar-toggle-floater");
        assert.ok(
          ["#e3b35e", "rgb(227, 179, 94)"].includes(desktopSidebarAndTokenCheck.elevatedDark.toLowerCase()),
          `深色主题下 --permission-elevated-color 应为 #e3b35e / rgb(227, 179, 94)，实际为 ${desktopSidebarAndTokenCheck.elevatedDark}`,
        );

        await ctx.cdp.clickSelector('[data-side-session-menu="true"] [data-menu-key="files"]');
        await new Promise(r => setTimeout(r, 80));
        await ctx.cdp.clickSelector(".conversation-pane");
        await new Promise(r => setTimeout(r, 80));
        const stillOpenOnDesktop = await ctx.cdp.eval(`Boolean(document.querySelector('[data-side-session-menu-panel="true"]'))`);
        assert.equal(stillOpenOnDesktop, true, "PC 端点击会话菜单项与正文区域后，常驻会话菜单不得自动收起");
        await ctx.cdp.clickSelector("#open-session-tools");
        await waitFor(ctx.cdp, `!document.querySelector('[data-side-session-menu-panel="true"]')`, { label: "关闭桌面会话主菜单" });
        // 收起桌面端刚才通过「文件」打开的右侧阅读器，避免切入手机视口时直接覆盖主会话顶栏
        await ctx.cdp.eval(`document.querySelector('button[aria-label="隐藏标签页"]')?.click()`);
        await new Promise(r => setTimeout(r, 240));

        // 切回浅色主题并切到手机 390×844 视口验证响应式渲染、抽屉镜像底图定位与无溢出/报错
        await ctx.cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
        await ctx.cdp.eval(`(() => {
          document.documentElement.dataset.theme = "light";
          document.documentElement.style.colorScheme = "light";
        })()`);
        await new Promise(r => setTimeout(r, 150));
        const mobileMetrics = await ctx.cdp.eval(`(() => {
          const app = document.querySelector('[data-slot="elves-workspace-app"]');
          const rect = app?.getBoundingClientRect();
          const headerRect = document.querySelector(".conversation-header")?.getBoundingClientRect();
          const paneRect = document.querySelector(".conversation-pane")?.getBoundingClientRect();
          const drawer = document.querySelector('[data-slot="mobile-sidebar-drawer"]');
          const drawerCs = drawer ? getComputedStyle(drawer) : null;
          const drawerMirror = drawer?.querySelector('[data-remote-background-mirror="true"]');
          const drawerMirrorCs = drawerMirror ? getComputedStyle(drawerMirror) : null;
          const drawerMirrorRect = drawerMirror ? drawerMirror.getBoundingClientRect() : null;
          return {
            width: Math.round(rect?.width || 0),
            height: Math.round(rect?.height || 0),
            overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
            headerTop: Math.round(headerRect?.top ?? -1),
            paneHeight: Math.round(paneRect?.height ?? 0),
            legacyLayers: document.querySelectorAll("img.remote-background-layer").length,
            drawerBg: drawerCs?.backgroundColor || "",
            drawerIsolation: drawerCs?.isolation || "",
            drawerMirrorPos: drawerMirrorCs?.position || "",
            drawerMirrorWidth: Math.round(drawerMirrorRect?.width ?? 0),
          };
        })()`);
        assert.equal(mobileMetrics.width, 390);
        assert.equal(mobileMetrics.overflowX, false, "手机 390×844 视口不得产生横向溢出");
        assert.equal(mobileMetrics.legacyLayers, 0, "手机端不得存在遗留 img.remote-background-layer");
        assert.ok(mobileMetrics.headerTop >= 0 && mobileMetrics.headerTop < 40, `手机端会话顶栏应位于顶部，实际 top=${mobileMetrics.headerTop}`);
        assert.ok(mobileMetrics.paneHeight > 400, `手机端会话正文区高度应正常，实际 height=${mobileMetrics.paneHeight}`);
        assert.notEqual(mobileMetrics.drawerBg, "rgba(0, 0, 0, 0)", "开启背景图时手机侧栏抽屉须保留不透明 var(--bg) 遮挡底层文字");
        assert.equal(mobileMetrics.drawerIsolation, "isolate", "手机侧栏抽屉须建立独立层叠上下文容纳 z-[-1] 镜像底图");
        assert.equal(mobileMetrics.drawerMirrorPos, "absolute", "手机端侧栏抽屉镜像底图必须绝对定位脱流");
        assert.equal(mobileMetrics.drawerMirrorWidth, 390, "手机端侧栏抽屉镜像底图应按 100vw 对齐整窗宽度");

        // 手机端打开会话菜单 -> 文件，验证基线 SideSessionMenu 与 MobileReaderOverlay 全屏覆盖层的隔离镜像背景与顶栏
        await ctx.cdp.clickSelector("#open-session-tools");
        await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-side-session-menu="true"] [data-menu-key="files"]'))`, {
          label: "打开手机会话主菜单",
        });
        await ctx.cdp.clickSelector('[data-side-session-menu="true"] [data-menu-key="files"]');
        await waitFor(ctx.cdp, `Boolean(document.querySelector('.elves-mobile-screen [data-slot="mobile-reader-header"]'))`, {
          label: "打开手机端全屏阅读器覆盖层",
        });
        const mobileReaderBg = await ctx.cdp.eval(`(() => {
          const screen = document.querySelector(".elves-mobile-screen");
          const screenCs = screen ? getComputedStyle(screen) : null;
          const mirror = screen?.querySelector('[data-slot="mobile-reader-background"]');
          const mirrorCs = mirror ? getComputedStyle(mirror) : null;
          const header = screen?.querySelector('[data-slot="mobile-reader-header"]');
          const headerRect = header?.getBoundingClientRect();
          return {
            isolation: screenCs?.isolation || "",
            screenBg: screenCs?.backgroundColor || "",
            mirrorPos: mirrorCs?.position || "",
            mirrorZ: mirrorCs?.zIndex || "",
            headerTop: Math.round(headerRect?.top ?? -1),
            legacyLayers: document.querySelectorAll("img.remote-background-layer").length,
          };
        })()`);
        assert.equal(mobileReaderBg.isolation, "isolate");
        assert.notEqual(mobileReaderBg.screenBg, "rgba(0, 0, 0, 0)", "手机全屏阅读器须保留不透明底色遮挡底层会话");
        assert.equal(mobileReaderBg.mirrorPos, "absolute");
        assert.equal(mobileReaderBg.mirrorZ, "-1");
        assert.ok(mobileReaderBg.headerTop >= 0 && mobileReaderBg.headerTop < 40, `手机全屏阅读器顶栏应贴顶，实际 top=${mobileReaderBg.headerTop}`);
        assert.equal(mobileReaderBg.legacyLayers, 0);
        // 点击手机全屏阅读器「返回」后，下层原会话主菜单应仍保持展开
        await ctx.cdp.eval(`(() => {
          const btn = Array.from(document.querySelectorAll('.elves-mobile-screen button')).find(el => el.textContent?.trim() === "返回");
          btn?.click();
        })()`);
        await waitFor(ctx.cdp, `!document.querySelector('.elves-mobile-screen')`, { label: "关闭手机端全屏阅读器覆盖层" });
        const menuKeptAfterReturn = await ctx.cdp.eval(`Boolean(document.querySelector('[data-side-session-menu-panel="true"]'))`);
        assert.equal(menuKeptAfterReturn, true, "手机端从会话菜单进入子页再返回时，原会话菜单应保持展开");

        ctx.errors.assertZeroErrors("场景 1（桌面直连/主题/响应式）");
      } finally {
        await ctx.close();
      }
    });

    // -------------------------------------------------------------------------
    // 场景 2：远程登录页与授权隔离（401 → 错密报错 → 离线设置保留状态 → 登录隔离 → 退出回登录页）
    // -------------------------------------------------------------------------
    await t.test("2. 远程登录页与授权隔离：错误提示、离线设置状态保留、Web 仅会话+设置、登出清态", async () => {
      mock.state.mode = "remote";
      mock.state.authenticated = false;
      mock.state.logoutCalls = 0;
      const ctx = await openTrackedPage(browser, { injectDesktop: false, viewport: { width: 1366, height: 768 } });
      try {
        // 模拟明文 HTTP 非安全上下文（crypto.randomUUID 不可用）且本地存储残留被污染旧键 elves-remote-login-client-id，
        // 验证远程登录页加载后自动清理污染值并生成合法 UUID v4，避免 /api/connect 触发 400。
        await ctx.cdp.send("Page.addScriptToEvaluateOnNewDocument", {
          source: `
            try {
              localStorage.removeItem("elves-login-client-id");
              localStorage.setItem("elves-remote-login-client-id", "elv-polluted-non-uuid-123");
              Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true });
            } catch {}
          `,
        });
        await ctx.cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-slot="elves-login-root"] #elves-access-key'))`, { label: "渲染远程登录页" });
        const clientIdMigration = await ctx.cdp.eval(`({
          current: localStorage.getItem("elves-login-client-id"),
          legacy: localStorage.getItem("elves-remote-login-client-id"),
          hasRandomUUID: typeof globalThis.crypto?.randomUUID,
        })`);
        assert.equal(clientIdMigration.hasRandomUUID, "undefined", "非安全上下文模拟须使 crypto.randomUUID 为 undefined");
        assert.match(
          String(clientIdMigration.current || ""),
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
          "无 crypto.randomUUID 时必须回退 crypto.getRandomValues 生成合法 UUID v4",
        );
        assert.equal(clientIdMigration.legacy, null, "被污染的旧键 elves-remote-login-client-id 须自动清理");

        // 1) 输入错误密钥提交 -> 显示错误提示
        await ctx.cdp.clickSelector("#elves-access-key");
        await ctx.cdp.send("Input.insertText", { text: "Wrong-Access-Key-0000" });
        await ctx.cdp.clickSelector("#elves-login-submit");
        const errHint = await waitFor(
          ctx.cdp,
          `(() => { const p = document.getElementById("elves-login-hint"); return p && !p.hidden && p.textContent.trim() ? p.textContent.trim() : ""; })()`,
          { label: "等待错误密钥提示" },
        );
        assert.match(errHint, /不正确|密钥/);

        // 2) 进入离线设置（fromLogin）并返回 -> 保留已输入密钥与表单状态
        await ctx.cdp.eval(`(() => {
          const btn = Array.from(document.querySelectorAll('[data-slot="elves-login-root"] button')).find(b => b.textContent.trim() === "设置");
          btn?.click();
        })()`);
        await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-slot="login-offline-settings"] [data-testid="settings-page"]'))`, {
          label: "挂载离线设置页",
        });
        await ctx.cdp.clickSelector('[data-testid="settings-login-return"]');
        await waitFor(ctx.cdp, `Boolean(document.querySelector('#elves-access-key') && !document.querySelector('[data-slot="login-offline-settings"]'))`, {
          label: "从离线设置返回登录页",
        });
        const preservedKey = await ctx.cdp.eval(`document.getElementById("elves-access-key").value`);
        assert.equal(preservedKey, "Wrong-Access-Key-0000", "从离线设置返回后必须保留原表单输入状态");

        // 3) 填入正确访问密钥登录 -> 直进工作区且严格隔离远程不可见入口
        await ctx.cdp.eval(`(() => {
          const input = document.getElementById("elves-access-key");
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(input, ${JSON.stringify(VALID_ACCESS_KEY)});
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        await ctx.cdp.clickSelector("#elves-login-submit");
        await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-slot="elves-workspace-app"]') && !document.querySelector('.boot-splash'))`, {
          label: "远程登录成功进入工作区且冷启动遮罩退场",
        });

        const remoteNav = await ctx.cdp.eval(`(() => {
          const routes = Array.from(document.querySelectorAll('[data-main-navigation="true"] [data-nav-route]')).map(el => el.getAttribute("data-nav-route"));
          return { routes };
        })()`);
        assert.deepEqual(remoteNav.routes, ["sessions", "settings"], "远程网页主导航严禁开放远程会话或代理管理器");

        // 4) 点击底部设置按钮弹出远程菜单（含「设置」与「退出」），选择「退出」并确认 -> 清空状态返回登录页
        await ctx.cdp.clickSelector('[data-main-navigation="true"] [data-nav-route="settings"]');
        const menuLabels = await waitFor(
          ctx.cdp,
          `(() => {
            const items = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]')).map(el => el.textContent.trim());
            return items.length ? items : null;
          })()`,
          { label: "弹出远程设置/退出菜单" },
        );
        assert.ok(
          menuLabels.some(l => l.includes("设置")),
          "远程菜单应包含「设置」",
        );
        assert.ok(
          menuLabels.some(l => l === "退出" || l.includes("退出")),
          "远程网页必须提供「退出」入口",
        );
        await ctx.cdp.eval(`(() => {
          const item = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]')).find(el => el.textContent.trim() === "退出" || el.textContent.includes("退出"));
          item?.click();
        })()`);
        await waitFor(
          ctx.cdp,
          `Array.from(document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')).some(b => b.textContent?.trim() === "退出")`,
          { label: "弹出退出确认弹窗", mock },
        );
        await new Promise(r => setTimeout(r, 260));
        const confirmClickInfo = await ctx.cdp.eval(`(() => {
          const btns = Array.from(document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button'));
          const btn = btns.find(b => b.textContent?.trim() === "退出");
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const topEl = document.elementFromPoint(cx, cy);
          return { x: cx, y: cy, hitSelf: Boolean(topEl && (topEl === btn || btn.contains(topEl))), topTag: topEl?.outerHTML?.slice(0, 120) || "", disabled: btn.disabled };
        })()`);
        assert.ok(confirmClickInfo && !confirmClickInfo.disabled, `退出确认按钮应可点击：${JSON.stringify(confirmClickInfo)}`);
        assert.equal(confirmClickInfo.hitSelf, true, `退出确认按钮不得被遮挡：${JSON.stringify(confirmClickInfo)}`);
        await ctx.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: confirmClickInfo.x, y: confirmClickInfo.y, button: "none" });
        await ctx.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: confirmClickInfo.x, y: confirmClickInfo.y, button: "left", clickCount: 1 });
        await ctx.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: confirmClickInfo.x, y: confirmClickInfo.y, button: "left", clickCount: 1 });
        await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-slot="elves-login-root"] #elves-access-key'))`, {
          timeoutMs: 6000,
          label: "退出后返回登录页",
          mock,
        });
        assert.equal(mock.state.logoutCalls, 1, "退出必须调用 /api/logout 撤销设备授权");

        ctx.errors.assertZeroErrors("场景 2（远程登录与授权隔离）");
      } finally {
        await ctx.close();
      }
    });

    // -------------------------------------------------------------------------
    // 场景 3：主工作区端到端全流（侧栏搜索、WS 流式 Markdown+LaTeX、ProseMirror 发送铁律、审批/问答/Elicitation、Reader 多标签+HTML 撤租约、导航保活）
    // -------------------------------------------------------------------------
    await t.test("3. 主工作区端到端全流：侧栏/流式 Markdown+LaTeX/ProseMirror 发送铁律/审批问答表单/Reader 多标签与状态保活", async () => {
      mock.state.mode = "desktop";
      mock.state.authenticated = true;
      mock.state.sendDelayMs = 0;
      mock.state.sendGate = null;
      mock.state.onSendArrived = null;
      mock.state.sendCalls.length = 0;
      mock.state.approveCalls.length = 0;
      mock.state.answerCalls.length = 0;
      mock.state.revokedLeases.length = 0;
      mock.state.pendingRequests.length = 0;

      let releaseSend = null;
      const ctx = await openTrackedPage(browser, { injectDesktop: true, viewport: { width: 1366, height: 768 } });
      try {
        await ctx.cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        await waitFor(
          ctx.cdp,
          `document.body.textContent.includes("重构验收对话") && !document.querySelector('[data-slot="elves-boot-overlay"]:not([aria-hidden="true"])')`,
          { label: "侧栏会话列表渲染完成且冷启动遮罩已退场", mock },
        );

        // 1) 侧栏项目/最近视图切换 + 搜索筛选
        const initialMode = await ctx.cdp.eval(`document.querySelector('[data-workspace-sidebar="true"]')?.getAttribute("data-sidebar-mode")`);
        await ctx.cdp.clickSelector('[data-sidebar-view-toggle="true"]');
        await waitFor(
          ctx.cdp,
          `document.querySelector('[data-workspace-sidebar="true"]')?.getAttribute("data-sidebar-mode") !== ${JSON.stringify(initialMode)}`,
          { label: "侧栏切换项目/最近视图" },
        );
        await ctx.cdp.clickSelector('[data-sidebar-search-toggle="true"]');
        await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-sidebar-search-control="true"] input'))`, { label: "展开侧栏搜索框" });
        await ctx.cdp.clickSelector('[data-sidebar-search-control="true"] input');
        await ctx.cdp.send("Input.insertText", { text: "重构验收" });
        await waitFor(
          ctx.cdp,
          `(() => {
            const side = document.querySelector('[data-workspace-sidebar="true"]')?.textContent || "";
            return side.includes("重构验收对话") && !side.includes("安全审计记录");
          })()`,
          { label: "侧栏关键词过滤生效" },
        );

        // 2) 点击会话加载历史 + WS 推送流式增量 Markdown（代码高亮 + LaTeX）
        await ctx.cdp.eval(`(() => {
          const side = document.querySelector('[data-workspace-sidebar="true"]');
          const label = Array.from(side.querySelectorAll("span")).find(el => el.textContent?.trim() === "重构验收对话");
          const target = label?.closest('[role="treeitem"], [role="option"], [role="button"], button, li') || label;
          target?.click();
        })()`);
        await waitFor(ctx.cdp, `document.getElementById("thread-title")?.textContent?.includes("重构验收对话")`, { label: "加载选中会话历史" });
        await waitFor(ctx.cdp, `document.querySelector('[data-role="conversation-pane"]')?.textContent?.includes("已完成 React 19 生产切流")`, {
          timeoutMs: 4000,
          label: "历史消息正文渲染",
          mock,
        });

        // 等待实时事件 WebSocket 建立
        await mock.waitForWsClient(5000);

        mock.pushEvent({ method: "turn/started", params: { threadId: "th-e2e-1", turn: { id: "turn-stream-1", status: "inProgress" } } });
        mock.pushEvent({
          method: "item/agentMessage/delta",
          params: {
            threadId: "th-e2e-1",
            turnId: "turn-stream-1",
            itemId: "msg-stream-1",
            delta: "流式回复测试：\n\n```ts\nconst answer: number = 42;\n```\n\n质能方程：$E = mc^2$\n",
          },
        });
        mock.pushEvent({
          method: "item/completed",
          params: {
            threadId: "th-e2e-1",
            turnId: "turn-stream-1",
            item: {
              id: "msg-stream-1",
              type: "agentMessage",
              status: "completed",
              text: "流式回复测试：\n\n```ts\nconst answer: number = 42;\n```\n\n质能方程：$E = mc^2$\n",
            },
          },
        });
        mock.pushEvent({ method: "turn/completed", params: { threadId: "th-e2e-1", turn: { id: "turn-stream-1", status: "completed" } } });

        const renderedRich = await waitFor(
          ctx.cdp,
          `(() => {
            const pane = document.querySelector('[data-role="conversation-pane"]');
            if (!pane) return null;
            const hasCode = Boolean(pane.querySelector("pre code"));
            const hasRawMathText = pane.textContent.includes("$E = mc^2$");
            const hasNoMathDom = !pane.querySelector('.md-math-inline, .md-math-block');
            const hasText = pane.textContent.includes("const answer: number = 42;");
            return hasCode && hasRawMathText && hasNoMathDom && hasText ? { hasCode, hasRawMathText, hasNoMathDom } : null;
          })()`,
          { label: "WS 流式 Markdown 代码高亮与原样文本渲染", mock },
        );
        assert.equal(renderedRich.hasCode, true);
        assert.equal(renderedRich.hasRawMathText, true);
        assert.equal(renderedRich.hasNoMathDom, true);

        // 3) ProseMirror 单实例输入 + 发送铁律校验（在途未确认前不提前插正文）
        await waitFor(
          ctx.cdp,
          `document.querySelectorAll('[data-role="prosemirror-host"].ProseMirror').length === 1 && document.querySelectorAll('.ProseMirror').length === 1`,
          { label: "挂载唯一 ProseMirror 编辑器实例", mock },
        );
        await ctx.cdp.clickSelector('[data-role="prosemirror-host"].ProseMirror');
        const sentProbeText = "E2E_PROSEMIRROR_NO_OPTIMISTIC_INSERT";
        await ctx.cdp.send("Input.insertText", { text: sentProbeText });
        await waitFor(ctx.cdp, `document.querySelector('[data-role="composer-send-button"]')?.disabled === false`, { label: "发送按钮激活" });
        mock.state.sendGate = new Promise(resolve => {
          releaseSend = resolve;
        });
        const sendArrived = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            mock.state.onSendArrived = null;
            reject(new Error("等待 /api/action/send 请求抵达 mock 服务端超时（5000ms）"));
          }, 5000);
          mock.state.onSendArrived = info => {
            clearTimeout(timer);
            resolve(info);
          };
        });
        await ctx.cdp.clickSelector('[data-role="composer-send-button"]');

        // 确认 /api/action/send 已抵达服务端且处于挂起态后，等待双 rAF 检查正文区严禁提前插入未确认用户消息
        await sendArrived;
        await ctx.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        const prematureInBody = await ctx.cdp.eval(`(() => {
          const transcript = document.querySelector('[data-role="conversation-pane"]');
          const editor = document.querySelector('[data-role="prosemirror-host"]');
          const bodyText = (transcript?.textContent || "").replace(editor?.textContent || "", "");
          return bodyText.includes(${JSON.stringify(sentProbeText)});
        })()`);
        assert.equal(prematureInBody, false, "发送铁律：在收到成功回执/原生事件前严禁提前插入会话正文");

        // 放行服务端响应，等待回执 + 原生 userMessage 事件到达后正文展示
        mock.state.sendGate = null;
        if (releaseSend) {
          const release = releaseSend;
          releaseSend = null;
          release();
        }
        await waitFor(
          ctx.cdp,
          `(() => {
            const transcript = document.querySelector('[data-role="conversation-pane"]');
            const editor = document.querySelector('[data-role="prosemirror-host"]');
            const bodyText = (transcript?.textContent || "").replace(editor?.textContent || "", "");
            return bodyText.includes(${JSON.stringify(sentProbeText)});
          })()`,
          { label: "收到原生确认后会话正文展示已发送消息" },
        );
        assert.equal(mock.state.sendCalls.length, 1);

        // 4) 审批 / 三段式问答 / MCP Elicitation 停靠交互
        mock.state.pendingRequests = [
          {
            id: "req-apr-1",
            threadId: "th-e2e-1",
            method: "item/commandExecution/requestApproval",
            params: { title: "执行构建验证", command: "npm run workspace:check", allowAlways: true },
          },
          {
            id: "req-q-1",
            threadId: "th-e2e-1",
            method: "item/tool/requestUserInput",
            params: {
              title: "选择发布策略",
              questions: [
                {
                  id: "q1",
                  header: "目标环境",
                  question: "请选择验收目标环境",
                  options: [
                    { label: "本机回环", description: "127.0.0.1 独立服务" },
                    { label: "测试环境", description: "隔离验证集群" },
                  ],
                },
              ],
            },
          },
          {
            id: "req-elic-1",
            threadId: "th-e2e-1",
            method: "mcpServer/elicitation/request",
            params: {
              serverName: "demo-mcp",
              message: "请提供验收标签名",
              requestedSchema: {
                type: "object",
                properties: { tag: { type: "string", title: "标签名", default: "wave4b" } },
                required: ["tag"],
              },
            },
          },
        ];
        mock.pushEvent({
          method: "remote/requestsChanged",
          params: {
            threadId: "th-e2e-1",
            requests: mock.state.pendingRequests,
            requestsEpoch: "e2e-req-2",
            requestsRevision: 3,
          },
        });

        // 4a) 审批/问答/Elicitation 停靠队列按到达顺序 FIFO 展示：先批准 approval，再依次完成 question 与 elicitation
        await waitFor(ctx.cdp, `document.querySelector('[data-role="approval-dock"]')?.getAttribute("data-dock-layer") === "approval"`, {
          label: "审批卡按 FIFO 首项停靠显示",
          mock,
        });
        await ctx.cdp.eval(`(() => {
          const btn = Array.from(document.querySelectorAll('[data-role="approval-dock"] button')).find(b => /批准|允许|同意/.test(b.textContent));
          btn?.click();
        })()`);
        await waitFor(ctx.cdp, `document.querySelector('[data-role="approval-dock"]')?.getAttribute("data-dock-layer") === "question"`, {
          label: "审批完成后切入三段式问答卡",
          mock,
        });
        assert.equal(mock.state.approveCalls.length, 1);

        // 4b) 三段式问答卡：点选选项并提交
        await ctx.cdp.eval(`(() => {
          const opt = Array.from(document.querySelectorAll('[data-role="approval-dock"] button')).find(b => b.textContent.includes("本机回环"));
          opt?.click();
        })()`);
        await ctx.cdp.eval(`(() => {
          const submit = Array.from(document.querySelectorAll('[data-role="approval-dock"] button')).find(b => /提交回答/.test(b.textContent));
          submit?.click();
        })()`);
        await waitFor(ctx.cdp, `document.querySelector('[data-role="approval-dock"]')?.getAttribute("data-dock-layer") === "elicitation"`, {
          label: "问答完成后切入 MCP Elicitation 表单",
          mock,
        });
        assert.equal(mock.state.answerCalls.length, 1);

        // 4c) MCP Elicitation 表单：提交接受并清空停靠区
        await ctx.cdp.eval(`(() => {
          const submit = Array.from(document.querySelectorAll('[data-role="approval-dock"] button')).find(b => /提交|确认|接受/.test(b.textContent));
          submit?.click();
        })()`);
        await waitFor(ctx.cdp, `!document.querySelector('[data-role="approval-dock"]')`, { label: "全部待处理完成后清空停靠区", mock });
        assert.equal(mock.state.answerCalls.length, 2);

        // 5) 右侧 WorkspaceReader 多标签：通过会话菜单打开文件树 -> demo.html -> HTML 沙箱预览 -> 变更 Diff（单/双栏 OPT-011）-> 关闭 HTML 预览撤租约
        const clickSessionMenuEntry = async key => {
          const visible = await ctx.cdp.eval(`Boolean(document.querySelector('[data-side-session-menu="true"] [data-menu-key="${key}"]'))`);
          if (!visible) {
            await ctx.cdp.clickSelector("#open-session-tools");
            await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-side-session-menu="true"] [data-menu-key="${key}"]'))`, {
              label: `展开会话菜单并显示 ${key}`,
              mock,
            });
          }
          await ctx.cdp.clickSelector(`[data-side-session-menu="true"] [data-menu-key="${key}"]`);
        };
        await clickSessionMenuEntry("files");
        await waitFor(ctx.cdp, `document.querySelector('[data-workspace-reader="desktop"]')?.getAttribute("data-open") === "true"`, {
          label: "打开右侧文件树阅读面板",
        });
        await waitFor(ctx.cdp, `document.querySelector('[data-workspace-reader="desktop"]')?.textContent?.includes("demo.html")`, {
          label: "文件树列表加载完成",
        });

        await ctx.cdp.eval(`(() => {
          const item = Array.from(document.querySelectorAll('[data-workspace-reader="desktop"] button')).find(b => b.textContent?.includes("README.md"));
          item?.click();
        })()`);
        await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-reader-view="file"][data-file-path="README.md"]'))`, {
          label: "打开 README.md 文件详情标签",
          mock,
        });

        // 切回文件树并点击 demo.html 直接触发受控 HTML 沙盒预览
        await clickSessionMenuEntry("files");
        await waitFor(ctx.cdp, `document.querySelector('[data-workspace-reader="desktop"]')?.textContent?.includes("demo.html")`, {
          label: "切回文件树",
          mock,
        });
        await ctx.cdp.eval(`(() => {
          const item = Array.from(document.querySelectorAll('[data-workspace-reader="desktop"] button')).find(b => b.textContent?.includes("demo.html"));
          item?.click();
        })()`);
        const iframePolicy = await waitFor(
          ctx.cdp,
          `document.querySelector('[data-workspace-reader="desktop"] iframe[data-sandbox-policy]')?.getAttribute("sandbox") || ""`,
          { label: "挂载受控 HTML 沙盒 iframe", mock },
        );
        assert.match(iframePolicy, /allow-scripts/, "隔离源 HTML 预览 iframe 必须带 sandbox 策略");

        // 打开变更标签并查看 Diff + 切换双栏（OPT-011）
        await clickSessionMenuEntry("changes");
        await waitFor(ctx.cdp, `document.querySelector('[data-workspace-reader="desktop"]')?.textContent?.includes("app.ts")`, {
          label: "打开变更列表标签",
          mock,
        });
        await ctx.cdp.eval(`(() => {
          const item = Array.from(document.querySelectorAll('[data-reader-view="changes"] button')).find(b => b.textContent?.includes("app.ts"));
          item?.click();
        })()`);
        await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-reader-view="diff"][data-file-path="src/app.ts"]'))`, {
          label: "打开 Diff 详情标签",
          mock,
        });
        await ctx.cdp.eval(`(() => {
          const splitBtn = Array.from(document.querySelectorAll('[data-reader-view="diff"] button, [data-reader-view="diff"] [role="radio"]')).find(
            el => el.textContent?.trim() === "双栏",
          );
          splitBtn?.click();
        })()`);
        await waitFor(
          ctx.cdp,
          `(() => {
            const view = document.querySelector('[data-reader-view="diff"]');
            if (!view) return false;
            if ((view.textContent || "").includes("elves-react-19")) return true;
            for (const host of view.querySelectorAll("*")) {
              if (host.shadowRoot && (host.shadowRoot.textContent || "").includes("elves-react-19")) return true;
            }
            return false;
          })()`,
          {
            label: "Diff 内容与双栏渲染正常",
            mock,
          },
        );

        // 切回 HTML 预览标签并关闭，验证调用 DELETE 撤销隔离预览租约（UIP-0042：标签关闭钮 aria-label 为「关闭demo.html」）
        await ctx.cdp.eval(`(() => {
          const tab = Array.from(document.querySelectorAll('[data-workspace-reader="desktop"] [role="tab"]')).find(t => t.textContent?.includes("demo.html"));
          tab?.click();
        })()`);
        await waitFor(ctx.cdp, `Boolean(document.querySelector('button[aria-label="关闭demo.html"], [aria-label="关闭 HTML 预览"]'))`, {
          label: "切回 HTML 预览标签",
          mock,
        });
        await ctx.cdp.eval(`document.querySelector('button[aria-label="关闭demo.html"], [aria-label="关闭 HTML 预览"]')?.click()`);
        await new Promise(r => setTimeout(r, 150));
        assert.ok(mock.state.revokedLeases.length >= 1, "关闭 HTML 预览必须调用 DELETE /api/workspace/html-preview-session/:leaseId 撤销租约");

        // 切回 Diff 标签，便于验证切换主导航后切回会话时右侧 Diff 标签完整保活
        await ctx.cdp.eval(`(() => {
          const tab = Array.from(document.querySelectorAll('[data-workspace-reader="desktop"] [role="tab"]')).find(t => t.textContent?.includes("app.ts"));
          tab?.click();
        })()`);
        await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-reader-view="diff"]'))`, { label: "切回 Diff 标签", mock });

        // 6) 切换主导航：设置（全分组与子页）、远程会话 -> 切回会话验证状态保活
        await ctx.cdp.clickSelector('[data-nav-route="settings"]');
        await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-testid="settings-page"]'))`, { label: "切入设置页" });
        const settingsGroups = await ctx.cdp.eval(`Array.from(document.querySelectorAll('[data-nav-group]')).map(el => el.getAttribute("data-nav-group"))`);
        assert.deepEqual(settingsGroups, ["personal", "agent", "extensions"], "桌面端设置页应展示个人/智能体/扩展分组");
        for (const subId of ["appearance", "shortcuts", "instances", "naming", "permissions", "instructions", "skills", "mcp", "hooks"]) {
          await ctx.cdp.clickSelector(`[data-testid="settings-nav-${subId}"]`);
        }

        await ctx.cdp.clickSelector('[data-nav-route="remote-access"]');
        await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-testid="remote-access-page"]'))`, { label: "切入远程会话页" });

        await ctx.cdp.clickSelector('[data-nav-route="sessions"]');
        const preservedSession = await waitFor(
          ctx.cdp,
          `(() => {
            const title = document.getElementById("thread-title")?.textContent || "";
            const readerOpen = document.querySelector('[data-workspace-reader="desktop"]')?.getAttribute("data-open");
            const hasDiff = Boolean(document.querySelector('[data-reader-view="diff"]'));
            return title.includes("重构验收对话") && readerOpen === "true" && hasDiff ? { title, readerOpen, hasDiff } : null;
          })()`,
          { label: "切回会话后状态与右侧阅读面板完整保活" },
        );
        assert.equal(preservedSession.hasDiff, true);

        ctx.errors.assertZeroErrors("场景 3（主工作区端到端全流）");
      } finally {
        mock.state.onSendArrived = null;
        mock.state.sendGate = null;
        if (releaseSend) {
          const release = releaseSend;
          releaseSend = null;
          release();
        }
        await ctx.close();
      }

      // 补充：Android 宿主模式下验证设置页完整 4 组 12 子页（含设备工具：通知事件 + 诊断日志）均正常渲染 0 报错
      mock.state.mode = "remote";
      mock.state.authenticated = true;
      const androidPage = await browser.openIsolatedPage();
      const androidCdp = new CdpClient(androidPage.pageWsUrl);
      await androidCdp.send("Page.enable");
      await androidCdp.send("Runtime.enable");
      await androidCdp.send("Log.enable");
      await androidCdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await androidCdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `window.ElvesAndroid = { postMessage: () => {} };`,
      });
      const androidErrors = attachErrorCollectors(androidCdp);
      try {
        await androidCdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        await waitFor(
          androidCdp,
          `Boolean(document.querySelector('[data-mobile-bottom-nav="true"] [aria-label="设置"]')) && !document.querySelector('[data-slot="elves-boot-overlay"]:not([aria-hidden="true"])')`,
          {
            label: "Android 底部导航展示设置入口且冷启动遮罩已退场",
            mock,
          },
        );
        await androidCdp.clickSelector('[data-mobile-bottom-nav="true"] [aria-label="设置"]');
        await androidCdp.eval(`(async () => {
          await new Promise(r => setTimeout(r, 80));
          if (!document.querySelector('[data-testid="settings-page"]')) {
            const item = Array.from(document.querySelectorAll('[role="menuitem"], button')).find(el => el.textContent?.trim() === "设置");
            item?.click();
          }
        })()`);
        await waitFor(androidCdp, `Boolean(document.querySelector('[data-testid="settings-page"]'))`, { label: "Android 切入设置页", mock });
        const allGroups = await androidCdp.eval(`Array.from(document.querySelectorAll('[data-nav-group]')).map(el => el.getAttribute("data-nav-group"))`);
        const allSubIds = await androidCdp.eval(
          `Array.from(document.querySelectorAll('[data-testid^="settings-nav-"]')).map(el => el.getAttribute("data-testid"))`,
        );
        assert.deepEqual(allGroups, ["personal", "agent", "extensions", "device"], "Android 端设置页应完整展示 4 个分组");
        assert.equal(allSubIds.length, 12, `设置页应完整包含 12 个子页入口，实际：${JSON.stringify(allSubIds)}`);
        await androidCdp.clickSelector('[data-testid="settings-nav-notifications"]');
        await androidCdp.clickSelector('[data-testid="settings-nav-diagnostics"]');
        androidErrors.assertZeroErrors("场景 3b（设置页 4 组 12 子页 Android 全覆盖）");
      } finally {
        androidCdp.close();
        await androidPage.close();
      }
    });

    // -------------------------------------------------------------------------
    // 场景 4：全局快捷键（F5 拦截 / Ctrl+F5 放行 / Esc 逐层收起浮层）与独立文件预览页
    // -------------------------------------------------------------------------
    await t.test("4. 全局快捷键拦截与独立文件预览页 /file-preview.html 零报错", async () => {
      mock.state.mode = "desktop";
      mock.state.authenticated = true;

      // 4a) 主页面 F5 vs Ctrl+F5 与 Esc 收起浮层
      const mainCtx = await openTrackedPage(browser, { injectDesktop: true, viewport: { width: 1366, height: 768 } });
      try {
        await mainCtx.cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
        await waitFor(mainCtx.cdp, `Boolean(document.querySelector('[data-slot="elves-workspace-app"]'))`, { label: "快捷键测试主工作区就绪" });

        const f5Results = await mainCtx.cdp.eval(`(() => {
          const plain = new KeyboardEvent("keydown", { key: "F5", code: "F5", keyCode: 116, bubbles: true, cancelable: true });
          window.dispatchEvent(plain);
          const ctrlShift = new KeyboardEvent("keydown", { key: "F5", code: "F5", keyCode: 116, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
          window.dispatchEvent(ctrlShift);
          const pureCtrl = new KeyboardEvent("keydown", { key: "F5", code: "F5", keyCode: 116, ctrlKey: true, bubbles: true, cancelable: true });
          window.dispatchEvent(pureCtrl);
          return { plainBlocked: plain.defaultPrevented, ctrlShiftBlocked: ctrlShift.defaultPrevented, pureCtrlAllowed: !pureCtrl.defaultPrevented };
        })()`);
        assert.equal(f5Results.plainBlocked, true, "普通 F5 必须被全局拦截");
        assert.equal(f5Results.ctrlShiftBlocked, true, "Ctrl+Shift+F5 必须被全局拦截");
        assert.equal(f5Results.pureCtrlAllowed, true, "纯 Ctrl+F5 必须放行强制刷新");

        // 打开实例筛选或会话菜单浮层并验证 Esc 收起
        await waitFor(mainCtx.cdp, `Boolean(document.querySelector('[data-sidebar-instance-filter="true"]'))`, { label: "实例筛选按钮就绪" });
        await mainCtx.cdp.clickSelector('[data-sidebar-instance-filter="true"]');
        await waitFor(mainCtx.cdp, `Boolean(document.querySelector('[role="menu"]'))`, { label: "浮层菜单展开" });
        await mainCtx.cdp.pressEscape();
        await waitFor(mainCtx.cdp, `!document.querySelector('[role="menu"]')`, { label: "按 Esc 收起浮层菜单" });

        mainCtx.errors.assertZeroErrors("场景 4a（全局快捷键与 Esc 浮层仲裁）");
      } finally {
        await mainCtx.close();
      }

      // 4b) 独立桌面文件预览页 /file-preview.html
      const previewCtx = await openTrackedPage(browser, { injectDesktop: true, viewport: { width: 1024, height: 720 } });
      try {
        await previewCtx.cdp.navigateAndWaitLoad(`${mock.baseUrl}/file-preview.html#kind=file&path=README.md&threadId=th-e2e-1`);
        const previewState = await waitFor(
          previewCtx.cdp,
          `(() => {
            const root = document.querySelector('[data-slot="elves-file-preview-standalone"]');
            const text = root?.textContent || "";
            return text.includes("Elves Workspace E2E") ? { title: document.title, hasContent: true } : null;
          })()`,
          { label: "独立文件预览页渲染 README.md" },
        );
        assert.equal(previewState.hasContent, true);
        assert.match(previewState.title, /README\.md/);

        previewCtx.errors.assertZeroErrors("场景 4b（独立文件预览页）");
      } finally {
        await previewCtx.close();
      }
    });
  } finally {
    await browser.close();
    await mock.close();
  }
});

// -----------------------------------------------------------------------------
// 独立真实 Chromium 验收：Claude 引导受理后主/侧会话立即移除排队行、正文保活不重复与刷新恢复（2026-12-23）
// -----------------------------------------------------------------------------
test("Claude 引导受理：主会话点击引导与吸收去重、刷新快照恢复、侧边会话独立同步（真实 Chromium 渲染）", async t => {
  const executable = await findHeadlessBrowserExecutable();
  if (!executable) {
    t.skip("本机未检测到可用无头 Chromium/Edge，跳过整壳 E2E 验证");
    return;
  }

  const mock = await startMockHarnessServer();
  const browser = await launchHeadlessBrowserProcess({
    executablePath: executable,
    prefix: "elves-claude-steer-e2e-",
  });

  try {
    mock.state.mode = "desktop";
    mock.state.authenticated = true;
    mock.state.serviceSideThreads = true;

    const mainTid = "th-e2e-2";
    const parentForSideTid = "th-e2e-1";
    const sideTid = "th-e2e-claude-side";

    const makeRunningClaudeTurn = (turnId, promptText) => ({
      id: turnId,
      status: "inProgress",
      _nativeUserId: `${turnId}-u1`,
      items: [
        { id: `${turnId}-u1`, type: "userMessage", clientId: `${turnId}-cid-0`, content: [{ type: "text", text: promptText }] },
        { id: `${turnId}-r1`, type: "reasoning", summary: [], content: [], status: "inProgress" },
        { id: `${turnId}-c1`, type: "commandExecution", command: "sleep 50", status: "inProgress" },
      ],
    });

    mock.state.threads[mainTid] = {
      ...mock.state.threads[mainTid],
      status: { type: "active" },
      capabilities: { remoteQueue: true, queueSendNow: true, queue: true, sideThreads: true },
    };
    mock.state.historyByThread[mainTid] = [makeRunningClaudeTurn("claude-main-turn-1", "请检查主会话构建")];
    mock.state.queuedByThread[mainTid] = [
      { id: "mq-guide-1", clientUserMessageId: "cid-main-guide-1", text: "主会话立即引导", content: [{ type: "text", text: "主会话立即引导" }] },
      { id: "mq-stay-2", clientUserMessageId: "cid-main-stay-2", text: "主会话后续排队", content: [{ type: "text", text: "主会话后续排队" }] },
    ];
    mock.state.threads[sideTid] = {
      id: sideTid,
      nativeId: "claude-side-native",
      title: "侧边排查会话",
      backend: "claude",
      instanceId: "claude:local",
      projectId: "elves-project-e2e-beta",
      cwd: "E:/code/elves-beta",
      updatedAt: Math.floor(Date.now() / 1000) - 5,
      status: { type: "active" },
      capabilities: { remoteQueue: true, queueSendNow: true, queue: true },
    };
    mock.state.historyByThread[sideTid] = [makeRunningClaudeTurn("claude-side-turn-1", "请检查侧边日志")];
    mock.state.queuedByThread[sideTid] = [
      {
        id: "sq-acc-1",
        clientUserMessageId: "cid-side-acc-1",
        text: "侧边已受理引导",
        content: [{ type: "text", text: "侧边已受理引导" }],
        remoteQueueSource: "native",
        remoteDeliveryState: "accepted",
        canSendNow: false,
        submission: { status: "accepted" },
      },
      { id: "sq-guide-2", clientUserMessageId: "cid-side-guide-2", text: "侧边再次引导", content: [{ type: "text", text: "侧边再次引导" }] },
      { id: "sq-stay-3", clientUserMessageId: "cid-side-stay-3", text: "侧边普通排队", content: [{ type: "text", text: "侧边普通排队" }] },
    ];
    mock.state.sideThreadsByParent[parentForSideTid] = [
      { id: sideTid, threadId: sideTid, title: "侧边排查会话", backend: "claude", status: { type: "active" }, ephemeral: false },
    ];

    // 1) 主会话点击「引导」→ 排队行立即移除、正文显示 1 条、运行中活动组保活、吸收后仍为 1 条；
    //    并在同一页面打开侧边会话验证：快照 accepted 行自动隐藏 + 点击引导立即隐藏 + 吸收去重 + 运行态保活
    const ctx1 = await openTrackedPage(browser, { injectDesktop: true, viewport: { width: 1366, height: 820 } });
    try {
      await ctx1.cdp.navigateAndWaitLoad(`${mock.baseUrl}/#thread=${encodeURIComponent(mainTid)}`);
      await waitFor(ctx1.cdp, `document.querySelectorAll('[data-pane-kind="main"] [data-role="queued-message-row"]').length === 2`, {
        label: "主会话初始两条排队消息渲染完成",
      });
      await ctx1.cdp.clickSelector('[data-pane-kind="main"] [data-role="queued-message-row"] [data-role="queued-steer-btn"]');
      const afterSteer = await waitFor(
        ctx1.cdp,
        `(() => {
          const main = document.querySelector('[data-pane-kind="main"]');
          if (!main) return null;
          const rows = [...main.querySelectorAll('[data-role="queued-message-row"]')].map(el => (el.textContent || "").trim());
          const bubbles = [...main.querySelectorAll('.user-bubble')].filter(el => (el.textContent || "").includes("主会话立即引导"));
          const runningGroups = main.querySelectorAll('details.activity-group[data-running="true"]').length;
          if (rows.length !== 1 || bubbles.length !== 1) return null;
          return { rows, bubbleCount: bubbles.length, runningGroups, hasSentBtn: rows.some(t => t.includes("已发送")) };
        })()`,
        { label: "主会话点击引导后排队行立即隐藏且正文出现" },
      );
      assert.equal(afterSteer.rows.length, 1);
      assert.match(afterSteer.rows[0], /主会话后续排队/);
      assert.equal(afterSteer.hasSentBtn, false, "已受理的引导行不得继续以「已发送」留在排队区");
      assert.ok(afterSteer.runningGroups >= 1, "引导受理后主会话正在执行的轮次必须保持 data-running=true");

      // 模拟 CLI 吸收后原生消息到达 + 队列移除 accepted 行 → 正文严格只有 1 条
      mock.state.queuedByThread[mainTid] = [mock.state.queuedByThread[mainTid][1]];
      mock.state.historyByThread[mainTid] = [
        {
          ...mock.state.historyByThread[mainTid][0],
          items: [
            ...mock.state.historyByThread[mainTid][0].items,
            { id: "native-main-guide-1", type: "userMessage", clientId: "cid-main-guide-1", content: [{ type: "text", text: "主会话立即引导" }] },
          ],
        },
      ];
      mock.pushEvent({
        method: "item/completed",
        params: {
          threadId: mainTid,
          turnId: "claude-main-turn-1",
          item: { id: "native-main-guide-1", type: "userMessage", clientId: "cid-main-guide-1", content: [{ type: "text", text: "主会话立即引导" }] },
        },
      });
      mock.state.queueRevision += 1;
      mock.pushEvent({
        method: "remote/queueUpdated",
        params: { threadId: mainTid, queuedMessages: mock.state.queuedByThread[mainTid], queueEpoch: "q-1", queueRevision: mock.state.queueRevision },
      });
      await waitFor(
        ctx1.cdp,
        `Boolean(document.querySelector('[data-pane-kind="main"] [data-item-id="native-main-guide-1"], [data-pane-kind="main"] [data-native-id="native-main-guide-1"]'))`,
        { label: "主会话原生引导消息到达并接管正文身份", mock },
      );
      await ctx1.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      const afterAbsorbCount = await ctx1.cdp.eval(`(() => {
        const main = document.querySelector('[data-pane-kind="main"]');
        return [...(main?.querySelectorAll('.user-bubble') || [])].filter(el => (el.textContent || "").includes("主会话立即引导")).length;
      })()`);
      assert.equal(afterAbsorbCount, 1, "CLI 吸收前后主会话正文中的引导消息必须始终只有 1 条");

      // 切到 Codex 主会话后打开 Claude 侧边会话 → 快照中的 accepted 行不进排队区、正文渲染 1 条、点击侧边引导后也立即移除排队行
      await ctx1.cdp.navigateAndWaitLoad(`${mock.baseUrl}/#thread=${encodeURIComponent(parentForSideTid)}`);
      await waitFor(
        ctx1.cdp,
        `Boolean(document.querySelector('#open-session-tools')) && (document.querySelector('[data-pane-kind="main"]')?.textContent || "").includes("请简要总结本次生产切流")`,
        { label: "切至支持侧边会话的主会话" },
      );
      await ctx1.cdp.clickSelector("#open-session-tools");
      await waitFor(ctx1.cdp, `Boolean(document.querySelector('[data-side-session-menu="true"] [data-menu-key="side:${sideTid}"]'))`, {
        label: "侧边会话菜单项出现",
      });
      await ctx1.cdp.clickSelector(`[data-side-session-menu="true"] [data-menu-key="side:${sideTid}"]`);
      const sideInitial = await waitFor(
        ctx1.cdp,
        `(() => {
          const side = document.querySelector('[data-pane-kind="side"]');
          if (!side) return null;
          const rows = [...side.querySelectorAll('[data-role="queued-message-row"]')].map(el => (el.textContent || "").trim());
          const bubbles = [...side.querySelectorAll('.user-bubble')].filter(el => (el.textContent || "").includes("侧边已受理引导"));
          const runningGroups = side.querySelectorAll('details.activity-group[data-running="true"]').length;
          if (rows.length !== 2 || bubbles.length !== 1) return null;
          return { rows, bubbleCount: bubbles.length, runningGroups, hasSentBtn: rows.some(t => t.includes("已发送")) };
        })()`,
        { label: "侧边会话隐藏快照 accepted 行并展示正文" },
      );
      assert.equal(sideInitial.hasSentBtn, false, "侧边会话不得把快照里的 accepted 行以「已发送」留在排队区");
      assert.match(sideInitial.rows[0], /侧边再次引导/);
      assert.match(sideInitial.rows[1], /侧边普通排队/);
      assert.ok(sideInitial.runningGroups >= 1, "侧边会话正在执行的轮次必须保持 data-running=true");

      // 关闭桌面常驻会话菜单后再点击侧边会话「引导」→ 排队行立即减少为 1 条，正文出现第 2 条引导且吸收后去重为 1 条
      await waitFor(
        ctx1.cdp,
        `(() => {
          const btn = document.querySelector("#open-session-tools");
          const panel = document.querySelector('[data-side-session-menu-panel="true"]');
          if (!btn || !panel || btn.getAttribute("aria-expanded") !== "true") return false;
          if (panel.inert || panel.hasAttribute("data-starting-style") || panel.hasAttribute("data-ending-style")) return false;
          const r = btn.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return Boolean(topEl && (topEl === btn || btn.contains(topEl)));
        })()`,
        { label: "等待桌面会话菜单按钮进入可点击稳定态", mock },
      );
      await ctx1.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      await ctx1.cdp.clickSelector("#open-session-tools");
      await waitFor(ctx1.cdp, `!document.querySelector('[data-side-session-menu-panel="true"]')`, {
        label: "收起桌面会话菜单面板以露出侧边会话",
      });
      await ctx1.cdp.clickSelector('[data-pane-kind="side"] [data-role="queued-message-row"] [data-role="queued-steer-btn"]');
      const sideAfterSteer = await waitFor(
        ctx1.cdp,
        `(() => {
          const side = document.querySelector('[data-pane-kind="side"]');
          if (!side) return null;
          const rows = [...side.querySelectorAll('[data-role="queued-message-row"]')].map(el => (el.textContent || "").trim());
          const bubbles = [...side.querySelectorAll('.user-bubble')].filter(el => (el.textContent || "").includes("侧边再次引导"));
          const runningGroups = side.querySelectorAll('details.activity-group[data-running="true"]').length;
          if (rows.length !== 1 || bubbles.length !== 1) return null;
          return { rows, bubbleCount: bubbles.length, runningGroups };
        })()`,
        { label: "侧边会话点击引导后排队行立即隐藏且正文出现" },
      );
      assert.match(sideAfterSteer.rows[0], /侧边普通排队/);
      assert.ok(sideAfterSteer.runningGroups >= 1, "侧边会话引导受理后运行态必须保持 data-running=true");

      mock.state.queuedByThread[sideTid] = [mock.state.queuedByThread[sideTid][2]];
      mock.state.historyByThread[sideTid] = [
        {
          ...mock.state.historyByThread[sideTid][0],
          items: [
            ...mock.state.historyByThread[sideTid][0].items,
            { id: "native-side-guide-2", type: "userMessage", clientId: "cid-side-guide-2", content: [{ type: "text", text: "侧边再次引导" }] },
          ],
        },
      ];
      mock.pushEvent({
        method: "item/completed",
        params: {
          threadId: sideTid,
          turnId: "claude-side-turn-1",
          item: { id: "native-side-guide-2", type: "userMessage", clientId: "cid-side-guide-2", content: [{ type: "text", text: "侧边再次引导" }] },
        },
      });
      await waitFor(
        ctx1.cdp,
        `Boolean(document.querySelector('[data-pane-kind="side"] [data-item-id="native-side-guide-2"], [data-pane-kind="side"] [data-native-id="native-side-guide-2"]'))`,
        { label: "侧边会话原生引导消息到达并接管正文身份", mock },
      );
      await ctx1.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      const sideAfterAbsorb = await ctx1.cdp.eval(`(() => {
        const side = document.querySelector('[data-pane-kind="side"]');
        return [...(side?.querySelectorAll('.user-bubble') || [])].filter(el => (el.textContent || "").includes("侧边再次引导")).length;
      })()`);
      assert.equal(sideAfterAbsorb, 1, "CLI 吸收前后侧边会话正文中的引导消息必须始终只有 1 条");

      ctx1.errors.assertZeroErrors("Claude 引导受理主/侧真实渲染");
    } finally {
      await ctx1.close();
    }

    // 2) 刷新页面 / 另一端新开会话：快照含未吸收 accepted 行 → 排队区不显示，正文直接可见且保活
    mock.state.historyByThread[mainTid] = [makeRunningClaudeTurn("claude-main-turn-1", "请检查主会话构建")];
    mock.state.queuedByThread[mainTid] = [
      {
        id: "mq-refresh-acc",
        clientUserMessageId: "cid-refresh-acc",
        text: "刷新恢复已受理引导",
        content: [{ type: "text", text: "刷新恢复已受理引导" }],
        remoteQueueSource: "native",
        remoteDeliveryState: "accepted",
        canSendNow: false,
        submission: { status: "accepted" },
      },
      { id: "mq-refresh-q", clientUserMessageId: "cid-refresh-q", text: "刷新保留普通排队", content: [{ type: "text", text: "刷新保留普通排队" }] },
    ];
    mock.state.queueRevision += 1;
    const ctx2 = await openTrackedPage(browser, { injectDesktop: true, viewport: { width: 1366, height: 820 } });
    try {
      await ctx2.cdp.navigateAndWaitLoad(`${mock.baseUrl}/#thread=${encodeURIComponent(mainTid)}`);
      const refreshState = await waitFor(
        ctx2.cdp,
        `(() => {
          const main = document.querySelector('[data-pane-kind="main"]');
          if (!main) return null;
          const rows = [...main.querySelectorAll('[data-role="queued-message-row"]')].map(el => (el.textContent || "").trim());
          const bubbles = [...main.querySelectorAll('.user-bubble')].filter(el => (el.textContent || "").includes("刷新恢复已受理引导"));
          const runningGroups = main.querySelectorAll('details.activity-group[data-running="true"]').length;
          if (rows.length !== 1 || bubbles.length !== 1) return null;
          return { rows, bubbleCount: bubbles.length, runningGroups, hasSentBtn: rows.some(t => t.includes("已发送")) };
        })()`,
        { label: "刷新或另一端打开主会话后同步隐藏 accepted 行并展示正文" },
      );
      assert.match(refreshState.rows[0], /刷新保留普通排队/);
      assert.equal(refreshState.hasSentBtn, false);
      assert.equal(refreshState.bubbleCount, 1);
      assert.ok(refreshState.runningGroups >= 1, "刷新恢复后正在执行的轮次必须保持 data-running=true");
      ctx2.errors.assertZeroErrors("Claude 引导受理刷新/跨端真实渲染");
    } finally {
      await ctx2.close();
    }
  } finally {
    await browser.close();
    await mock.close();
  }
});

test("独立 Harness 生产包：点击已有侧边会话与新建侧边会话多次重渲染零白屏（React Compiler 生产回归）", async t => {
  const executable = await findHeadlessBrowserExecutable();
  if (!executable) {
    t.skip("本机未检测到可用无头 Chromium/Edge，跳过生产包侧边会话回归");
    return;
  }

  const mock = await startMockHarnessServer();
  const browser = await launchHeadlessBrowserProcess({
    executablePath: executable,
    prefix: "elves-side-session-prod-e2e-",
  });

  try {
    const parentTid = "th-e2e-1";
    const existingSideTid = "side-e2e-existing-1";
    mock.state.serviceSideThreads = true;
    mock.state.threads[parentTid] = {
      ...mock.state.threads[parentTid],
      capabilities: { sideThreads: true, remoteQueue: true, queue: true },
    };
    mock.state.threads[existingSideTid] = {
      id: existingSideTid,
      nativeId: "codex-side-native-1",
      title: "已有侧边排查",
      backend: "codex",
      instanceId: "codex:local",
      projectId: "elves-project-e2e-alpha",
      cwd: "E:/code/elves-alpha",
      parentThreadId: parentTid,
      updatedAt: Math.floor(Date.now() / 1000) - 5,
      status: { type: "idle" },
      ephemeral: true,
      canPersist: true,
      hasUnreadTurn: false,
    };
    mock.state.historyByThread[existingSideTid] = [
      {
        id: "side-existing-turn-1",
        status: "completed",
        items: [
          { id: "side-u-1", type: "userMessage", text: "检查侧边会话二次渲染" },
          { id: "side-a-1", type: "agentMessage", status: "completed", text: "已有侧边会话首帧与重渲染正文正常" },
        ],
      },
    ];
    mock.state.sideThreadsByParent[parentTid] = [
      {
        id: existingSideTid,
        threadId: existingSideTid,
        parentThreadId: parentTid,
        title: "已有侧边排查",
        backend: "codex",
        instanceId: "codex:local",
        status: { type: "idle" },
        ephemeral: true,
        canPersist: true,
        updatedAt: Math.floor(Date.now() / 1000) - 5,
      },
    ];

    const ctx = await openTrackedPage(browser, { injectDesktop: true, viewport: { width: 1366, height: 820 } });
    try {
      await ctx.cdp.navigateAndWaitLoad(`${mock.baseUrl}/#thread=${encodeURIComponent(parentTid)}`);
      await waitFor(
        ctx.cdp,
        `Boolean(document.querySelector('#open-session-tools')) && (document.querySelector('[data-pane-kind="main"]')?.textContent || "").includes("已完成 React 19 生产切流")`,
        { label: "独立 Harness 生产包主会话就绪" },
      );

      // 1) 点击已有侧边会话并连续推送状态更新触发 React Compiler 缓存路径重渲染，不得触发 React #310 白屏
      await ctx.cdp.clickSelector("#open-session-tools");
      await waitFor(ctx.cdp, `Boolean(document.querySelector('[data-side-session-menu="true"] [data-menu-key="side:${existingSideTid}"]'))`, {
        label: "已有侧边会话菜单项出现",
      });
      await ctx.cdp.clickSelector(`[data-side-session-menu="true"] [data-menu-key="side:${existingSideTid}"]`);
      await waitFor(ctx.cdp, `(document.querySelector('[data-pane-kind="side"]')?.textContent || "").includes("已有侧边会话首帧与重渲染正文正常")`, {
        label: "点击已有侧边会话后正常渲染正文",
      });

      // 连续触发 2 轮同参数重渲染（模拟生产环境 useSideThreadLoader / useSideSessionMetrics 挂载后立即刷新状态）
      mock.pushEvent({ method: "thread/status/changed", params: { threadId: existingSideTid, status: { type: "active" } } });
      await ctx.cdp.eval(`new Promise(r => setTimeout(r, 80))`);
      mock.pushEvent({ method: "thread/status/changed", params: { threadId: existingSideTid, status: { type: "idle" } } });
      await ctx.cdp.eval(`new Promise(r => setTimeout(r, 120))`);

      const afterExistingRerender = await ctx.cdp.eval(`({
        hasMain: (document.querySelector('[data-pane-kind="main"]')?.textContent || "").includes("已完成 React 19 生产切流"),
        hasSide: (document.querySelector('[data-pane-kind="side"]')?.textContent || "").includes("已有侧边会话首帧与重渲染正文正常"),
        hasErrorFallback: Boolean(document.querySelector('[data-slot="workspace-error-boundary-fallback"]')),
      })`);
      assert.equal(afterExistingRerender.hasMain, true, "已有侧边会话重渲染后主会话不得白屏消失");
      assert.equal(afterExistingRerender.hasSide, true, "已有侧边会话二次渲染后正文必须保持可见");
      assert.equal(afterExistingRerender.hasErrorFallback, false, "正常侧边会话不得落入错误边界降级态");

      // 2) 在菜单中点击「新建侧边会话」，确认完成创建接替到新侧边会话并再次重渲染零异常
      await ctx.cdp.clickSelector('[data-side-session-menu-panel="true"] button[aria-label="新建侧边会话"]');
      const createdSideId = `side-created-${parentTid}-2`;
      await waitFor(
        ctx.cdp,
        `(() => {
          const pane = document.querySelector('[data-reader-view="side"][data-thread-id="${createdSideId}"]');
          return pane && (pane.textContent || "").includes("新建侧边会话 2 已就绪");
        })()`,
        { label: "新建侧边会话接替并正常挂载渲染", timeoutMs: 8000 },
      );
      mock.pushEvent({ method: "thread/status/changed", params: { threadId: createdSideId, status: { type: "active" } } });
      await ctx.cdp.eval(`new Promise(r => setTimeout(r, 80))`);
      mock.pushEvent({ method: "thread/status/changed", params: { threadId: createdSideId, status: { type: "idle" } } });
      await ctx.cdp.eval(`new Promise(r => setTimeout(r, 120))`);

      const afterCreateRerender = await ctx.cdp.eval(`({
        hasMain: (document.querySelector('[data-pane-kind="main"]')?.textContent || "").includes("已完成 React 19 生产切流"),
        hasNewSide: (document.querySelector('[data-reader-view="side"][data-thread-id="${createdSideId}"]')?.textContent || "").includes("新建侧边会话 2 已就绪"),
        hasErrorFallback: Boolean(document.querySelector('[data-slot="workspace-error-boundary-fallback"]')),
      })`);
      assert.equal(afterCreateRerender.hasMain, true, "新建侧边会话后主会话必须保持可见");
      assert.equal(afterCreateRerender.hasNewSide, true, "新建侧边会话多次重渲染后正文必须保持可见");
      assert.equal(afterCreateRerender.hasErrorFallback, false, "新建侧边会话不得触发错误边界降级");

      ctx.errors.assertZeroErrors("独立 Harness 生产包侧边会话点击与新建回归");
    } finally {
      await ctx.close();
    }
  } finally {
    await browser.close();
    await mock.close();
  }
});
