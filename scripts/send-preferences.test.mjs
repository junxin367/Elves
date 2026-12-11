// OPT-003（设置中切换会话发送方式）+ OPT-010（发送快捷键切换）单元测试与真实无头 Chromium 端到端验收。
import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import crypto from "node:crypto";
import http from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnHidden } from "./hidden-process.mjs";

import {
  SEND_SHORTCUT_MODES,
  SESSION_SEND_MODES,
  formatSendShortcutLabels,
  normalizeSendShortcut,
  normalizeSessionSendMode,
  resolveEffectiveSessionSendMode,
  resolveSendShortcutAction,
  shouldResetComposerModelChoice,
} from "../assets/harness/features/composer/composer-rules.js";
import { defaultSharedSettings } from "../assets/harness/features/settings/shared-state.js";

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

test("OPT-010 + OPT-003 纯规则矩阵：默认值、按键仲裁、macOS/Windows 标签与受限降级判定", () => {
  // 1) 默认共享设置值保持现行习惯
  const defaults = defaultSharedSettings();
  assert.equal(defaults.sendShortcut, "ctrl_enter");
  assert.equal(defaults.sessionSendMode, "queue");
  assert.deepEqual(SEND_SHORTCUT_MODES, ["ctrl_enter", "enter"]);
  assert.deepEqual(SESSION_SEND_MODES, ["queue", "steer"]);
  assert.equal(normalizeSendShortcut("enter"), "enter");
  assert.equal(normalizeSendShortcut("unknown"), "ctrl_enter");
  assert.equal(normalizeSessionSendMode("steer"), "steer");
  assert.equal(normalizeSessionSendMode("unknown"), "queue");

  // 2) Windows/Linux 与 macOS 文案标签
  const winEnter = formatSendShortcutLabels("enter", { isMac: false });
  assert.equal(winEnter.sendKey, "Enter");
  assert.equal(winEnter.newlineKey, "Ctrl + Enter");
  assert.equal(winEnter.settingSummary, "Enter 发送，Ctrl + Enter 换行");
  assert.match(winEnter.sidePlaceholder, /Enter 发送/);

  const macCtrl = formatSendShortcutLabels("ctrl_enter", { isMac: true });
  assert.equal(macCtrl.sendKey, "⌘ + Enter");
  assert.equal(macCtrl.newlineKey, "Enter");
  assert.equal(macCtrl.settingSummary, "⌘ + Enter 发送，Enter 换行");
  assert.match(macCtrl.sidePlaceholder, /⌘ \+ Enter 发送/);

  // 3) ctrl_enter 模式按键仲裁
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true }, { mode: "ctrl_enter" }), "send");
  assert.equal(resolveSendShortcutAction({ key: "Enter", metaKey: true }, { mode: "ctrl_enter" }), "send");
  assert.equal(resolveSendShortcutAction({ key: "Enter" }, { mode: "ctrl_enter" }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", shiftKey: true }, { mode: "ctrl_enter" }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, shiftKey: true }, { mode: "ctrl_enter" }), "none");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, altKey: true }, { mode: "ctrl_enter" }), "none");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, repeat: true }, { mode: "ctrl_enter" }), "ignore");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, isComposing: true }, { mode: "ctrl_enter" }), "ignore");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, keyCode: 229 }, { mode: "ctrl_enter" }), "ignore");

  // 4) enter 模式按键仲裁（Ctrl/⌘+Enter 主换行，保留 Shift+Enter 兼容换行，防重与 IME 保护）
  assert.equal(resolveSendShortcutAction({ key: "Enter" }, { mode: "enter" }), "send");
  assert.equal(resolveSendShortcutAction({ key: "Enter", repeat: true }, { mode: "enter" }), "ignore");
  assert.equal(resolveSendShortcutAction({ key: "Enter", isComposing: true }, { mode: "enter" }), "ignore");
  assert.equal(resolveSendShortcutAction({ key: "Enter", keyCode: 229 }, { mode: "enter" }), "ignore");
  assert.equal(resolveSendShortcutAction({ key: "Enter" }, { mode: "enter", isComposing: true }), "ignore");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true }, { mode: "enter" }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", metaKey: true }, { mode: "enter" }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", shiftKey: true }, { mode: "enter" }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", shiftKey: true }, { mode: "enter", allowShiftEnterNewline: false }), "none");
  assert.equal(resolveSendShortcutAction({ key: "Enter", altKey: true }, { mode: "enter" }), "none");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, shiftKey: true }, { mode: "enter" }), "none");
  // 4b) 手机/PWA/Android 触屏软键盘在 enter 模式下保底换行，Android 外接物理键盘（code="Enter"）遵循设置
  assert.equal(resolveSendShortcutAction({ key: "Enter", code: "" }, { mode: "enter", touchOnly: true, isAppleTouch: false }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", code: "Unidentified" }, { mode: "enter", touchOnly: true, isAppleTouch: false }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", code: "Enter" }, { mode: "enter", touchOnly: true, isAppleTouch: false }), "send");
  assert.equal(resolveSendShortcutAction({ key: "Enter", code: "Enter" }, { mode: "enter", touchOnly: true, isAppleTouch: true }), "newline");

  // 5) 会话执行中有效发送方式判定与 5 类受限态静默降级
  assert.equal(resolveEffectiveSessionSendMode({ preference: "steer", active: false, serviceSupported: true }).effective, "idle");
  assert.equal(resolveEffectiveSessionSendMode({ preference: "queue", active: true, serviceSupported: true }).effective, "queue");
  assert.equal(resolveEffectiveSessionSendMode({ preference: "steer", active: true, serviceSupported: false }).effective, "queue");
  assert.equal(resolveEffectiveSessionSendMode({ preference: "steer", active: true, serviceSupported: true, backend: "codex" }).effective, "steer");
  assert.equal(resolveEffectiveSessionSendMode({ preference: "steer", active: true, serviceSupported: true, backend: "claude", claudeNativeQueue: true }).effective, "steer");

  const compactRes = resolveEffectiveSessionSendMode({ preference: "steer", active: true, compacting: true, serviceSupported: true });
  assert.equal(compactRes.effective, "queue");
  assert.equal(compactRes.restricted, true);
  assert.match(compactRes.restrictedReason, /压缩/);

  const reqRes = resolveEffectiveSessionSendMode({ preference: "steer", active: true, hasPendingRequests: true, serviceSupported: true });
  assert.equal(reqRes.effective, "queue");
  assert.equal(reqRes.restricted, true);
  assert.match(reqRes.restrictedReason, /回答|审批/);

  const claudePrintRes = resolveEffectiveSessionSendMode({ preference: "steer", active: true, backend: "claude", claudeNativeQueue: false, serviceSupported: true });
  assert.equal(claudePrintRes.effective, "queue");
  assert.equal(claudePrintRes.restricted, true);

  const agyOldRes = resolveEffectiveSessionSendMode({
    preference: "steer",
    active: true,
    backend: "antigravity",
    thread: { capabilities: { supportsSteering: false } },
    serviceSupported: true,
  });
  assert.equal(agyOldRes.effective, "queue");
  assert.equal(agyOldRes.restricted, true);
  assert.match(agyOldRes.restrictedReason, /Antigravity/);

  const agyPassiveRes = resolveEffectiveSessionSendMode({
    preference: "steer",
    active: true,
    backend: "antigravity",
    thread: { passiveActiveTurnId: "passive-1", activeTurnId: null, capabilities: { supportsSteering: true } },
    serviceSupported: true,
  });
  assert.equal(agyPassiveRes.effective, "queue");
  assert.equal(agyPassiveRes.restricted, true);
  assert.match(agyPassiveRes.restrictedReason, /续跑/);

  // 架构收敛（R3-2）：shouldResetComposerModelChoice 单一权威判定矩阵
  const baseChoice = { version: 3, model: "claude-sonnet-4-6", effort: "high", applies: true };
  assert.equal(shouldResetComposerModelChoice({ prompt: "普通" }, baseChoice, { currentVersion: 3, backend: "claude" }), true);
  assert.equal(shouldResetComposerModelChoice({ prompt: "普通" }, baseChoice, { currentVersion: 3, backend: "antigravity" }), true);
  assert.equal(shouldResetComposerModelChoice({ prompt: "普通" }, baseChoice, { currentVersion: 3, backend: "codex" }), false);
  assert.equal(shouldResetComposerModelChoice({ prompt: "普通" }, baseChoice, { allowModelReset: false, currentVersion: 3, backend: "claude" }), false);
  assert.equal(shouldResetComposerModelChoice({ prompt: "普通" }, baseChoice, { currentVersion: 4, backend: "claude" }), false);
  assert.equal(
    shouldResetComposerModelChoice({ prompt: "引导", sendMode: "steer" }, { ...baseChoice, applies: false }, { currentVersion: 3, backend: "claude" }),
    false,
    "applies=false 的直发引导绝不清空预选模型与思考深度"
  );
  assert.equal(
    shouldResetComposerModelChoice({ prompt: "引导", sendMode: "steer" }, { version: 3, model: "claude-sonnet-4-6", effort: "high" }, { currentVersion: 3, backend: "antigravity" }),
    false,
    "无 model/reasoningEffort 的 steer 载荷即使缺少 applies 标记也不得清空预选"
  );
  assert.equal(
    shouldResetComposerModelChoice({ prompt: "空闲发", sendMode: "steer", model: "claude-sonnet-4-6" }, baseChoice, { currentVersion: 3, backend: "claude" }),
    true,
    "空闲已应用新模型的发送送达后正常重置本地覆盖"
  );
});

async function findChromiumExecutable() {
  const candidates = [
    process.env.ELVES_TEST_BROWSER,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ].filter(Boolean);
  for (const file of candidates) {
    if (existsSync(file)) return file;
  }
  const pwRoot = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "ms-playwright") : "";
  if (pwRoot && existsSync(pwRoot)) {
    const dirs = (await readdir(pwRoot)).filter(name => name.startsWith("chromium-")).sort().reverse();
    for (const dir of dirs) {
      const exe = path.join(pwRoot, dir, "chrome-win", "chrome.exe");
      if (existsSync(exe)) return exe;
      const exe64 = path.join(pwRoot, dir, "chrome-win64", "chrome.exe");
      if (existsSync(exe64)) return exe64;
    }
  }
  return null;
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
        resolve: result => { clearTimeout(timer); resolve(result); },
        reject: err => { clearTimeout(timer); reject(err); },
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
  async pressEnter({ ctrl = false, shift = false } = {}) {
    const modifiers = (ctrl ? 2 : 0) | (shift ? 8 : 0);
    await this.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      modifiers,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      modifiers,
    });
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function launchHeadlessBrowser(exePath) {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "elves-opt003-010-"));
  const proc = spawnHidden(exePath, [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });

  const wsBrowserUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Chrome startup timeout: ${stderr}`)), 15000);
    const onData = chunk => {
      stderr += chunk.toString("utf8");
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    proc.stderr.on("data", onData);
    proc.stdout.on("data", onData);
    proc.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${stderr}`));
    });
  });

  const debugPort = new URL(wsBrowserUrl).port;
  const targetResp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  const targets = await targetResp.json();
  const pageTarget = targets.find(item => item.type === "page" && item.webSocketDebuggerUrl);
  assert.ok(pageTarget, "未找到 Chromium 页面调试目标");
  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  return {
    cdp,
    async close() {
      cdp.close();
      try { proc.kill(); } catch {}
      await new Promise(resolve => setTimeout(resolve, 150));
      await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const header = payload.length < 126
    ? Buffer.from([0x81, payload.length])
    : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

function createWsFrameDecoder(onMessage) {
  let buffer = Buffer.alloc(0);
  return chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + length) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : null;
      const data = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + length));
      buffer = buffer.subarray(offset + maskLen + length);
      if (mask) {
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      }
      if (opcode === 0x01) {
        try { onMessage(JSON.parse(data.toString("utf8"))); } catch {}
      }
    }
  };
}

async function startSendPreferencesMockServer() {
  const state = {
    capabilities: {
      serviceSideThreads: true,
      serviceSubagents: true,
      queueSendRecovery: true,
      sharedSettings: true,
      sendShortcut: true,
      sessionSendMode: true,
      messageEdit: true,
    },
    readOnly: false,
    failNextSharedSave: false,
    sharedRevision: 1,
    sharedSettings: {
      conversationWidth: 950,
      projectThreadLimit: 5,
      sendShortcut: "ctrl_enter",
      sessionSendMode: "queue",
      sessionTypes: { codex: true, claude: false, antigravity: false },
      sessionInstances: { "codex:local": true },
      sessionFilter: "all",
      sidebar: { mode: null, chats: null, projects: null, pinned: null, showPinned: false, prioritySort: "default" },
      newChat: {},
      notifications: { enabled: false, approval: true, question: true, completed: true, failed: false },
    },
    threadActive: false,
    requests: [],
    skillsPending: true,
    skillsResolvers: [],
    sendRequests: [],
    editRequests: [],
    sharedSaves: [],
    apiLog: [],
    nextSendResponse: null,
  };

  const wsClients = new Set();
  const sseClients = new Set();
  const pushEvent = msg => {
    const raw = JSON.stringify(msg);
    const frame = encodeWsTextFrame(raw);
    for (const sock of [...wsClients]) {
      try { sock.write(frame); } catch {}
    }
    for (const res of [...sseClients]) {
      try { res.write(`data: ${raw}\n\n`); } catch {}
    }
  };

  const buildSnapshot = () => ({
    revision: state.sharedRevision,
    epoch: "opt003-010-epoch-1",
    instanceRevision: 1,
    stored: { ...state.sharedSettings },
    settings: { ...state.sharedSettings },
  });

  const buildThread = () => ({
    id: "thread-opt-1",
    title: "发送设置验收会话",
    backend: "codex",
    instanceId: "codex:local",
    cwd: "/workspace/demo",
    updatedAt: 2000,
    status: { type: state.threadActive ? "active" : "idle" },
    activeTurnId: state.threadActive ? "turn-running-1" : null,
    turns: [{
      id: "turn-1",
      status: state.threadActive ? "inProgress" : "completed",
      items: [
        {
          id: "u-1",
          type: "userMessage",
          status: "completed",
          content: [{ type: "text", text: "可编辑的历史消息" }],
          editable: true,
          messageMetadata: { editable: true, editIndex: 0, messageId: "u-1", turnId: "turn-1" },
        },
        {
          id: "a-1",
          type: "agentMessage",
          status: state.threadActive ? "inProgress" : "completed",
          text: "助手回复正文",
        },
      ],
    }],
    queueEpoch: "opt003-010-q-epoch",
    queueRevision: 0,
    queuedMessages: [],
    queuedEdits: [],
    requests: [...state.requests],
    messageEditReady: true,
    capabilities: { messageEdit: true, sideThreads: true },
  });

  async function handleApi(pathname, body, headers = {}) {
    if (pathname === "/api/session") {
      return {
        status: 200,
        body: {
          authenticated: true,
          readOnly: state.readOnly,
          allowApprovals: true,
          serviceConnected: true,
          transport: "desktop",
          sharedSettings: buildSnapshot(),
          device: { id: "dev-opt-1", createdAtMs: 1700000000000 },
          capabilities: { ...state.capabilities },
        },
      };
    }
    if (pathname === "/api/channels") {
      return {
        status: 200,
        body: {
          ok: true,
          schemaVersion: 1,
          deviceId: "dev-opt-1",
          serverId: "00000000-0000-4000-8000-000000000001",
          token: "0".repeat(64),
          mediaToken: "1".repeat(64),
          expiresAtMs: Date.now() + 3600_000,
          requestRoutingVersion: 2,
          revision: 1,
          secondaryEnabled: false,
          origins: [],
        },
      };
    }
    if (pathname === "/api/settings/shared") {
      if (body?.operation === "save") {
        state.sharedSaves.push(body.patch || {});
        if (state.failNextSharedSave) {
          state.failNextSharedSave = false;
          return { status: 409, body: { ok: false, message: "模拟保存失败" } };
        }
        Object.assign(state.sharedSettings, body.patch || {});
        state.sharedRevision += 1;
        const snapshot = buildSnapshot();
        pushEvent({ method: "remote/settingsChanged", params: { kind: "preferences", snapshot } });
        return { status: 200, body: { ok: true, snapshot } };
      }
      return { status: 200, body: { ok: true, snapshot: buildSnapshot() } };
    }
    if (pathname === "/api/settings/environments") {
      return {
        status: 200,
        body: {
          types: [{ id: "codex", label: "Codex" }],
          instances: [{ id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true, legacyDefault: true }],
        },
      };
    }
    if (pathname === "/api/read/sidebar") {
      return {
        status: 200,
        body: {
          preferences: { mode: "list", sort: "updated_at" },
          projects: [{ id: "proj-demo", name: "demo", path: "/workspace/demo", threads: [] }],
          pinnedThreads: [],
          recent: [{
            id: "thread-opt-1",
            title: "发送设置验收会话",
            backend: "codex",
            instanceId: "codex:local",
            cwd: "/workspace/demo",
            updatedAt: 2000,
            status: { type: state.threadActive ? "active" : "idle" },
          }],
          hasMoreRecent: false,
          unreadSideThreads: [],
        },
      };
    }
    if (pathname === "/api/read/thread") {
      return { status: 200, body: { thread: buildThread() } };
    }
    if (pathname === "/api/read/history") {
      const t = buildThread();
      return { status: 200, body: { data: [...t.turns].reverse(), turnIds: t.turns.map(x => x.id), nextCursor: null } };
    }
    if (pathname === "/api/read/models") {
      return {
        status: 200,
        body: {
          data: [{ id: "gpt-5.4", displayName: "GPT-5.4", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }],
          catalogComplete: true,
        },
      };
    }
    if (pathname === "/api/read/skills") {
      if (state.skillsPending) {
        await new Promise(resolve => state.skillsResolvers.push(resolve));
      }
      return { status: 200, body: { skills: [] } };
    }
    if (pathname === "/api/read/relatedThreads") {
      return { status: 200, body: { ok: true, threadId: body.threadId, subagents: [], completedSubagents: [], sideThreads: [] } };
    }
    if (pathname === "/api/read/scheduledMessages") {
      return { status: 200, body: { ok: true, threadId: body.threadId, messages: [], summary: { count: 0, nextSendAtMs: null }, revision: 1 } };
    }
    if (pathname === "/api/action/send") {
      const requestId = headers["idempotency-key"] || `req-send-${state.sendRequests.length + 1}`;
      state.sendRequests.push(body);
      const custom = state.nextSendResponse;
      state.nextSendResponse = null;
      if (typeof custom === "function") return custom(body, requestId);
      return {
        status: 200,
        body: {
          requestId,
          state: "completed",
          result: {
            ok: true,
            threadId: body.threadId,
            turnId: "turn-new-1",
            clientUserMessageId: body.clientUserMessageId,
            deliveryState: "accepted",
            steered: body.sendMode === "steer" && state.threadActive,
            queuedMessages: [],
          },
        },
      };
    }
    if (pathname === "/api/action/editMessage") {
      const requestId = headers["idempotency-key"] || `req-edit-${state.editRequests.length + 1}`;
      state.editRequests.push(body);
      return {
        status: 200,
        body: {
          requestId,
          state: "completed",
          result: {
            ok: true,
            threadId: body.threadId,
            deliveryState: "accepted",
            queuedMessages: [],
          },
        },
      };
    }
    if (pathname === "/api/action/approve") {
      const requestId = headers["idempotency-key"] || `req-approve-${Date.now()}`;
      state.requests = [];
      return {
        status: 200,
        body: {
          requestId,
          state: "completed",
          result: {
            ok: true,
            threadId: body.threadId,
            requests: [],
            requestsEpoch: "opt003-010-req-epoch",
            requestsRevision: 99,
          },
        },
      };
    }
    if (pathname.startsWith("/api/action/")) {
      const requestId = headers["idempotency-key"] || `req-action-${Date.now()}`;
      return { status: 200, body: { requestId, state: "completed", result: { ok: true } } };
    }
    return { status: 200, body: { ok: true } };
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ method: "remote/connected", params: { serverId: "srv-opt-1" } })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (reqUrl.pathname.startsWith("/api/")) {
      let raw = "";
      for await (const chunk of req) raw += chunk.toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      const reply = await handleApi(reqUrl.pathname, body, req.headers || {});
      state.apiLog.push(`${req.method} ${reqUrl.pathname} -> ${reply.status}`);
      res.writeHead(reply.status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(reply.body));
      return;
    }
    const pathname = reqUrl.pathname === "/" ? "/index.html" : reqUrl.pathname;
    const filePath = path.resolve(assetRoot, pathname.replace(/^\/+/, ""));
    if (!filePath.startsWith(assetRoot) || !existsSync(filePath)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
    res.end(await readFile(filePath));
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    wsClients.add(socket);
    const decode = createWsFrameDecoder(async msg => {
      if (msg?.type === "rpc" && typeof msg.id === "string" && typeof msg.action === "string") {
        const apiPath = msg.action.includes("/") ? `/api/${msg.action}` : `/api/read/${msg.action}`;
        const reply = await handleApi(apiPath, msg.payload || {});
        if (wsClients.has(socket)) {
          try {
            socket.write(encodeWsTextFrame(JSON.stringify({
              method: "remote/rpcResult",
              id: msg.id,
              status: reply.status,
              body: reply.body,
            })));
          } catch {}
        }
      }
    });
    socket.on("data", decode);
    socket.on("close", () => wsClients.delete(socket));
    socket.on("error", () => wsClients.delete(socket));
    try {
      socket.write(encodeWsTextFrame(JSON.stringify({ method: "remote/connected", params: { serverId: "srv-opt-1" } })));
    } catch {}
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    origin: `http://127.0.0.1:${port}`,
    state,
    pushEvent,
    async close() {
      for (const resolve of state.skillsResolvers.splice(0)) resolve();
      for (const sock of [...wsClients]) { try { sock.destroy(); } catch {} }
      wsClients.clear();
      for (const res of [...sseClients]) { try { res.end(); } catch {} }
      sseClients.clear();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

test("真实无头 Chromium 端到端验收（OPT-003 + OPT-010）：设置页 36px 分段切换、快捷键页联动、Enter/Ctrl+Enter 换行发送、引导图标与静默降级无顶部提示", async t => {
  const exePath = await findChromiumExecutable();
  if (!exePath) {
    t.skip("当前环境未检测到 Chrome/Edge 可执行文件");
    return;
  }

  const mock = await startSendPreferencesMockServer();
  const browser = await launchHeadlessBrowser(exePath);
  const { cdp } = browser;

  async function waitFor(expr, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await cdp.eval(expr);
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const diag = await cdp.eval(`(async () => {
      const st = await import("/core/state.js");
      const ss = await import("/features/settings/shared-state.js");
      return {
        connected: st.connected,
        session: st.session ? { readOnly: st.session.readOnly, caps: st.session.capabilities } : null,
        sharedReady: ss.sharedSettingsState.ready,
        sharedError: ss.sharedSettingsState.error,
        sharedSettings: ss.sharedSettingsState.settings,
        noticeClass: document.getElementById("notice")?.className,
        noticeText: document.getElementById("notice")?.textContent,
        shortcutDisabled: document.querySelector('#appearance-send-shortcut-slot [data-segmented-value="enter"]')?.disabled,
        promptValue: document.getElementById("prompt")?.value,
        sendBtnAction: document.getElementById("send")?.dataset?.action,
        sendBtnDisabled: document.getElementById("send")?.disabled,
        sendStatus: document.querySelector(".composer-send-status")?.textContent,
        editSendDisabled: document.querySelector(".message-editor-send")?.disabled,
        editStatus: document.querySelector(".message-editor-status")?.textContent,
        activeTag: document.activeElement?.className || document.activeElement?.id || document.activeElement?.tagName,
      };
    })()`).catch(() => null);
    throw new Error(`等待页面条件超时：${expr}\nsendRequests=${JSON.stringify(mock.state.sendRequests)}\neditRequests=${JSON.stringify(mock.state.editRequests)}\napiLog=${JSON.stringify(mock.state.apiLog.slice(-25))}\ndiag=${JSON.stringify(diag)}\nexceptions=${JSON.stringify(cdp.exceptions)}`);
  }

  try {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 860,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Page.navigate", { url: `${mock.origin}/#thread=thread-opt-1` });
    await waitFor(`document.querySelector("main.conversation")?.dataset.threadId === "thread-opt-1" && document.getElementById("prompt") != null`);

    // 1) 打开设置页（PC 网页点击底部设置按钮会先弹「设置/退出」菜单），校验「常规 → 会话发送」结构、36px 分段切换器高度与非交互行容器
    async function openSettingsPage() {
      await cdp.eval(`document.getElementById("appearance-button")?.click()`);
      await waitFor(`document.getElementById("appearance-send-section") != null || document.querySelector("#active-popup .popup-option") != null`);
      const needsMenuClick = await cdp.eval(`document.getElementById("appearance-send-section") == null`);
      if (needsMenuClick) {
        await cdp.eval(`[...document.querySelectorAll("#active-popup .popup-option")].find(b => b.textContent.includes("设置"))?.click()`);
      }
      await waitFor(`document.getElementById("appearance-send-section") != null`);
    }
    await openSettingsPage();

    const settingsMetrics = await cdp.eval(`(() => {
      const section = document.getElementById("appearance-send-section");
      const title = section?.querySelector("h4")?.textContent?.trim();
      const fields = [...section.querySelectorAll(".appearance-field")];
      const segs = [...section.querySelectorAll(".ui-segmented.appearance-send-segmented")];
      const shortcutHint = document.getElementById("appearance-send-shortcut-hint")?.textContent?.trim();
      const modeHint = document.getElementById("appearance-send-mode-hint")?.textContent?.trim();
      const modeRowTitle = fields[1]?.querySelector(".appearance-field-copy > span")?.textContent?.trim();
      const cardSiblings = [...section.children].map(el => el.className || el.id || el.tagName);
      return {
        title,
        fieldTags: fields.map(f => f.tagName),
        segHeights: segs.map(s => Math.round(s.getBoundingClientRect().height)),
        shortcutHint,
        modeHint,
        modeRowTitle,
        hasExtraSummaryAfterCard: /当前发送|修改即保存/.test(section.textContent || ""),
        cardSiblings,
      };
    })()`);
    assert.equal(settingsMetrics.title, "会话发送");
    assert.deepEqual(settingsMetrics.fieldTags, ["DIV", "DIV"], "行容器必须是非交互 div");
    assert.equal(settingsMetrics.modeRowTitle, "发送当前");
    assert.equal(settingsMetrics.modeHint, "执行中发消息时的处理方式");
    assert.match(settingsMetrics.shortcutHint, /发送，Enter 换行$/);
    assert.equal(settingsMetrics.hasExtraSummaryAfterCard, false, "审定稿要求卡片下方不得放置冗余键位摘要条或保存说明");
    for (const h of settingsMetrics.segHeights) {
      assert.ok(Math.abs(h - 36) <= 1, `分段切换器高度应严格对齐 36px 基线，实际 ${h}px`);
    }

    // 点击左侧标题区域不误触发右侧分段切换器
    await cdp.eval(`document.querySelector(".appearance-send-shortcut-field .appearance-field-copy")?.click()`);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(mock.state.sharedSaves.length, 0, "点击行左侧文案不得触发保存");

    // 2) 保存失败时自动回滚选中态并弹出错误 Toast
    await waitFor(`document.querySelector('#appearance-send-shortcut-slot [data-segmented-value="enter"]')?.disabled === false`);
    mock.state.failNextSharedSave = true;
    await cdp.eval(`document.querySelector('#appearance-send-shortcut-slot [data-segmented-value="enter"]')?.click()`);
    await waitFor(`document.getElementById("notice")?.classList.contains("error") === true`);
    const rolledBack = await cdp.eval(`document.querySelector('#appearance-send-shortcut-slot [data-segmented-value="ctrl_enter"]')?.getAttribute("aria-selected")`);
    assert.equal(rolledBack, "true", "保存失败必须回滚至已确认值");
    await cdp.eval(`document.getElementById("notice")?.classList.remove("visible", "error")`);

    // 3) 切换为 Enter 发送与引导方式，验证即时保存与「快捷键」页实时联动 + 跳转回常规页
    await cdp.eval(`document.querySelector('#appearance-send-shortcut-slot [data-segmented-value="enter"]')?.click()`);
    await waitFor(`document.getElementById("appearance-send-shortcut-hint")?.textContent?.includes("Enter 发送") && document.querySelector('#appearance-send-mode-slot [data-segmented-value="steer"]')?.disabled === false`);
    await cdp.eval(`document.querySelector('#appearance-send-mode-slot [data-segmented-value="steer"]')?.click()`);
    await waitFor(`document.querySelector('#appearance-send-mode-slot [data-segmented-value="steer"]')?.getAttribute("aria-selected") === "true" && document.querySelector('#appearance-send-mode-slot [data-segmented-value="steer"]')?.disabled === false`);

    // 切到快捷键页，校验发送/换行两行键帽已同步更新
    await cdp.eval(`document.getElementById("appearance-shortcuts-entry")?.click()`);
    await waitFor(`document.getElementById("appearance-shortcuts-page")?.hidden === false`);
    const shortcutRows = await cdp.eval(`({
      send: document.querySelector('[data-shortcut-row="send"] kbd')?.textContent?.trim(),
      newline: document.querySelector('[data-shortcut-row="newline"] kbd')?.textContent?.trim(),
    })`);
    assert.equal(shortcutRows.send, "Enter");
    assert.match(shortcutRows.newline, /Enter \/ Shift \+ Enter$/);

    // 点击「修改发送快捷键」跳回常规页
    await cdp.eval(`document.getElementById("appearance-shortcuts-edit-send")?.click()`);
    await waitFor(`document.getElementById("appearance-general-page")?.hidden === false`);

    // 返回会话页
    await cdp.eval(`document.querySelector('.main-navigation-button[data-page="chat"]')?.click() || document.querySelector('.appearance-close')?.click()`);
    await waitFor(`document.getElementById("prompt")?.offsetParent != null`);

    // 4) Enter 模式下 ProseMirror：空内容按 Enter 不发送且不插空行；Ctrl+Enter 与 Shift+Enter 换行；纯 Enter 发送
    await cdp.eval(`(() => { const p = document.getElementById("prompt"); p.focus(); })()`);
    await cdp.pressEnter();
    assert.equal(mock.state.sendRequests.length, 0, "空输入按 Enter 不得发送");
    const afterEmptyEnter = await cdp.eval(`document.getElementById("prompt").value`);
    assert.equal(afterEmptyEnter, "", "Enter 发送模式下空内容按 Enter 不得插入空行");

    // 输入第一行 -> Ctrl+Enter 换行 -> 输入第二行 -> Shift+Enter 兼容换行 -> 输入第三行 -> Enter 发送
    await cdp.send("Input.insertText", { text: "第一行" });
    await cdp.pressEnter({ ctrl: true });
    await cdp.send("Input.insertText", { text: "第二行" });
    await cdp.pressEnter({ shift: true });
    await cdp.send("Input.insertText", { text: "第三行" });
    const multilineDraft = await cdp.eval(`document.getElementById("prompt").value`);
    assert.equal(multilineDraft, "第一行\n第二行\n第三行", "Enter 发送模式下 Ctrl+Enter 与 Shift+Enter 均应真实换行");
    assert.equal(mock.state.sendRequests.length, 0);

    await cdp.eval(`document.getElementById("prompt").focus()`);
    await cdp.pressEnter();
    await waitFor(`document.getElementById("prompt").value === ""`);
    assert.equal(mock.state.sendRequests.length, 1);
    assert.equal(mock.state.sendRequests[0].prompt, "第一行\n第二行\n第三行");
    assert.equal(mock.state.sendRequests[0].sendMode, "steer");

    // 5) `/` 斜杠菜单冷加载无可用项时按纯 Enter 不穿透误发
    await cdp.eval(`document.getElementById("prompt").focus()`);
    await cdp.send("Input.insertText", { text: "/abc" });
    await waitFor(`document.getElementById("skill-menu")?.hidden === false`);
    await cdp.pressEnter();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(mock.state.sendRequests.length, 1, "斜杠菜单冷加载打开态按纯 Enter 不得穿透触发误发");
    for (const resolve of mock.state.skillsResolvers.splice(0)) resolve();
    mock.state.skillsPending = false;
    await cdp.eval(`(() => { const p = document.getElementById("prompt"); p.value = ""; p.dispatchEvent(new Event("input", { bubbles: true })); })()`);

    // 6) 执行中 + 引导方式：按钮图标切换 steer、Tooltip 含快捷键；服务端受限降级（steeringFallback: true）绝不弹顶部 notice
    mock.state.threadActive = true;
    mock.pushEvent({ method: "turn/started", params: { threadId: "thread-opt-1", turn: { id: "turn-running-1", status: "inProgress", items: [] } } });
    await waitFor(`(document.getElementById("prompt")?.placeholder || "").includes("直接引导当前任务")`);
    await cdp.eval(`document.getElementById("prompt").focus()`);
    await cdp.send("Input.insertText", { text: "执行中引导测试" });
    await waitFor(`document.getElementById("send")?.dataset.sendIcon === "steer"`);
    const sendBtnMeta = await cdp.eval(`({
      iconKind: document.getElementById("send")?.dataset.sendIcon,
      ariaLabel: document.getElementById("send")?.getAttribute("aria-label"),
      title: document.getElementById("send")?.title,
    })`);
    assert.equal(sendBtnMeta.iconKind, "steer");
    assert.equal(sendBtnMeta.ariaLabel, "引导当前任务");
    assert.equal(sendBtnMeta.title, "直接引导当前任务（Enter）");

    // 6b) 审查回归：悬停 sendBtn 打开定制气泡后，收到审批事件须实时刷新气泡文案且不重新挂回原生 title，审批结案后恢复 steer 引导态
    await cdp.eval(`(() => {
      const btn = document.getElementById("send");
      btn.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    })()`);
    await waitFor(`Boolean(document.getElementById("composer-hover-tooltip"))`);
    const hoverBefore = await cdp.eval(`({
      tip: document.getElementById("composer-hover-tooltip")?.textContent?.trim() || "",
      hasNativeTitle: document.getElementById("send")?.hasAttribute("title"),
    })`);
    assert.equal(hoverBefore.tip, "直接引导当前任务（Enter）");
    assert.equal(hoverBefore.hasNativeTitle, false, "悬停显示定制气泡期间必须剥离原生 title");
    mock.state.requests = [{
      id: "req-approve-1",
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-opt-1", command: "echo hi" },
    }];
    mock.pushEvent({
      method: "remote/requestsChanged",
      params: {
        threadId: "thread-opt-1",
        requests: [...mock.state.requests],
      },
    });
    await waitFor(`document.getElementById("send")?.dataset.sendIcon === "arrowUp"`);
    const waitingMeta = await cdp.eval(`({
      iconKind: document.getElementById("send")?.dataset.sendIcon,
      placeholder: document.getElementById("prompt")?.placeholder || "",
      tip: document.getElementById("composer-hover-tooltip")?.textContent?.trim() || "",
      hasNativeTitle: document.getElementById("send")?.hasAttribute("title"),
    })`);
    assert.equal(waitingMeta.iconKind, "arrowUp");
    assert.match(waitingMeta.placeholder, /等待回答或审批/);
    assert.match(waitingMeta.tip, /等待回答或审批/);
    assert.equal(waitingMeta.hasNativeTitle, false, "悬停期间更新发送按钮提示不得重新挂回原生 title");
    mock.state.requests = [];
    mock.pushEvent({
      method: "remote/requestsChanged",
      params: { threadId: "thread-opt-1", requests: [] },
    });
    await waitFor(`document.getElementById("send")?.dataset.sendIcon === "steer"`);
    await cdp.eval(`document.getElementById("send")?.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }))`);

    // 6b-2) 审查回归：审批经 HTTP 快照结案（无 WS 推送）时，主面板按钮也须立即从 arrowUp 恢复为 steer 引导态
    mock.state.requests = [{
      id: "req-approve-http-1",
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-opt-1", command: "echo ok", availableDecisions: ["accept", "decline"] },
    }];
    mock.pushEvent({
      method: "remote/requestsChanged",
      params: { threadId: "thread-opt-1", requests: [...mock.state.requests] },
    });
    await waitFor(`document.getElementById("send")?.dataset.sendIcon === "arrowUp" && document.querySelector('#approval-area button') != null`);
    await cdp.eval(`(() => {
      const btns = [...document.querySelectorAll('#approval-area button')];
      const acceptBtn = btns.find(b => /允许|批准|通过|接受/.test(b.textContent || ""));
      acceptBtn?.click();
    })()`);
    await waitFor(`document.getElementById("send")?.dataset.sendIcon === "steer"`);

    // 6b-3) 审查回归：悬停 sendBtn 打开定制气泡期间按钮变为 disabled 后，移出鼠标气泡必须关闭不残留
    await cdp.eval(`(() => {
      const btn = document.getElementById("send");
      btn.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    })()`);
    await waitFor(`Boolean(document.getElementById("composer-hover-tooltip"))`);
    await cdp.eval(`(() => {
      const btn = document.getElementById("send");
      btn.disabled = true;
      document.body.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    })()`);
    await waitFor(`document.getElementById("composer-hover-tooltip") == null`);
    await cdp.eval(`document.getElementById("send").disabled = false`);

    // 回归校验（R3-2 真实运行时验证，取代静态正则）：
    // 在真实 Chromium 运行时构造 Claude 执行中 steer 提交 + 预选模型/深度，
    // 走完整 draft-restore.js::clearSubmittedDraft -> session-send-controller.js::clearSessionSubmittedInput 慢回执清理链，
    // 以及直接调用 composer.clearSubmittedInput（侧边面板路径），验证预选模型与深度不被清空；
    // 再验证普通已应用模型的提交确实正常重置。
    const slowReceiptCheck = await cdp.eval(`(async () => {
      const { clearSubmittedDraft } = await import("/features/composer/draft-restore.js");
      const { submittedDrafts } = await import("/features/composer/drafts.js");
      const { setSelectedEffort, setSelectedModel } = await import("/features/composer/options-state.js");
      const { getMainConversationPane, getMainPaneComposer, readMainComposerState } = await import("/core/pane-registry.js");
      const mainPane = getMainConversationPane();
      const origThread = mainPane.state.thread;
      const composer = getMainPaneComposer();
      const promptEl = document.getElementById("prompt");
      // 临时将实时主面板切换到 Claude 共享会话态并预选模型/思考深度
      mainPane.state.thread = {
        ...origThread,
        backend: "claude",
        instanceId: "claude:local",
        capabilities: { ...(origThread?.capabilities || {}), remoteQueue: true, queue: true },
      };
      setSelectedModel("claude-sonnet-4-6");
      setSelectedEffort("high");
      promptEl.value = "慢回执引导测试";
      promptEl.dispatchEvent(new Event("input", { bubbles: true }));
      const version = readMainComposerState().modelChoiceVersion;
      const steerPayload = {
        threadId: origThread.id,
        prompt: "慢回执引导测试",
        clientUserMessageId: "slow-steer-1",
        sendMode: "steer",
      };
      submittedDrafts.set(steerPayload, {
        text: "慢回执引导测试",
        skills: [],
        attachments: [],
        quotes: [],
        goalMode: null,
        scheduledAtMs: null,
        modelChoice: { version, model: "claude-sonnet-4-6", effort: "high", applies: false },
      });
      // 1) 主面板慢回执路径（会穿透 clearSubmittedDraft -> composer.clearSubmittedInput）
      clearSubmittedDraft(steerPayload, true);
      const afterMainSlow = {
        prompt: promptEl.value,
        model: readMainComposerState().selectedModel,
        effort: readMainComposerState().selectedEffort,
      };
      // 2) 侧边面板直调路径（composer.clearSubmittedInput 默认 allowModelReset = true）
      promptEl.value = "慢回执引导测试";
      promptEl.dispatchEvent(new Event("input", { bubbles: true }));
      composer.clearSubmittedInput(steerPayload, { persistDelete: false });
      const afterSideSlow = {
        prompt: promptEl.value,
        model: readMainComposerState().selectedModel,
        effort: readMainComposerState().selectedEffort,
      };
      // 3) 对照组：普通已应用模型的提交必须正常重置本地覆盖
      const normalPayload = {
        threadId: origThread.id,
        prompt: "普通模型提交",
        clientUserMessageId: "slow-normal-1",
        model: "claude-sonnet-4-6",
        reasoningEffort: "high",
      };
      submittedDrafts.set(normalPayload, {
        text: "普通模型提交",
        skills: [],
        attachments: [],
        quotes: [],
        goalMode: null,
        scheduledAtMs: null,
        modelChoice: { version, model: "claude-sonnet-4-6", effort: "high", applies: true },
      });
      promptEl.value = "普通模型提交";
      promptEl.dispatchEvent(new Event("input", { bubbles: true }));
      composer.clearSubmittedInput(normalPayload, { persistDelete: false });
      const afterNormal = {
        prompt: promptEl.value,
        model: readMainComposerState().selectedModel,
        effort: readMainComposerState().selectedEffort,
      };
      // 恢复原始测试会话状态
      submittedDrafts.delete(steerPayload);
      submittedDrafts.delete(normalPayload);
      mainPane.state.thread = origThread;
      promptEl.value = "执行中引导测试";
      promptEl.dispatchEvent(new Event("input", { bubbles: true }));
      return { afterMainSlow, afterSideSlow, afterNormal };
    })()`);
    assert.deepEqual(
      slowReceiptCheck.afterMainSlow,
      { prompt: "", model: "claude-sonnet-4-6", effort: "high" },
      "R3-2 主面板慢回执清理 steer 草稿后不得清空预选模型与思考深度"
    );
    assert.deepEqual(
      slowReceiptCheck.afterSideSlow,
      { prompt: "", model: "claude-sonnet-4-6", effort: "high" },
      "R3-2 侧边面板直调 clearSubmittedInput 清理 steer 草稿后不得清空预选模型与思考深度"
    );
    assert.deepEqual(
      slowReceiptCheck.afterNormal,
      { prompt: "", model: "", effort: "" },
      "对照组：已应用新模型的普通提交清理后应正常重置本地预选覆盖"
    );

    // 回归校验：执行中 steer 提交不附带撤回定时消息残留的 permissionMode
    const sendControllerSource = await readFile(path.join(repoRoot, "assets/harness/features/composer/session-send-controller.js"), "utf8");
    assert.match(
      sendControllerSource,
      /!wasCreating\s*&&\s*!activeSteerSubmission\s*&&\s*draft\.scheduledMessage\?\.permissionMode/,
      "执行中直发引导必须排除撤回定时消息残留的 permissionMode"
    );

    // 模拟后端受限态自动降级为入队并返回 steeringFallback: true，断言顶部 #notice 绝不显示
    await cdp.eval(`document.getElementById("notice")?.classList.remove("visible", "error")`);
    mock.state.nextSendResponse = (body, requestId) => ({
      status: 200,
      body: {
        requestId,
        state: "completed",
        result: {
          ok: true,
          confirmed: true,
          threadId: body.threadId,
          deliveryState: "queued",
          steeringFallback: true,
          steeringFallbackReason: "当前有待处理审批或问答，消息已加入排队",
          queueEpoch: "opt003-010-q-epoch",
          queueRevision: 1,
          queuedEdits: [],
          queuedMessages: [{
            id: "q-fb-1",
            text: body.prompt,
            clientUserMessageId: body.clientUserMessageId,
            state: "queued",
            paused: false,
          }],
        },
      },
    });
    await cdp.eval(`document.getElementById("prompt").focus()`);
    await cdp.pressEnter();
    await waitFor(`document.getElementById("prompt").value === "" && document.querySelectorAll(".queued-message").length === 1`);
    await new Promise(resolve => setTimeout(resolve, 120));
    const noticeState = await cdp.eval(`({
      visible: document.getElementById("notice")?.classList.contains("visible"),
      text: document.getElementById("notice")?.textContent || "",
    })`);
    assert.equal(noticeState.visible, false, "用户明确拍板：受限态降级入队绝不在顶部弹出 notice 提示");

    // 7) 历史消息行内编辑框同步跟随 Enter 发送与 Ctrl+Enter 换行
    mock.state.threadActive = false;
    mock.pushEvent({ method: "thread/queue/changed", params: { threadId: "thread-opt-1", queueEpoch: "opt003-010-q-epoch", queueRevision: 2, queuedMessages: [], queuedEdits: [] } });
    mock.pushEvent({ method: "turn/completed", params: { threadId: "thread-opt-1", turn: { id: "turn-running-1", status: "completed", items: [] } } });
    await waitFor(`document.querySelector('button[aria-label="编辑并再次发送"]') != null && document.querySelectorAll('.queued-message').length === 0`);
    await cdp.eval(`document.querySelector('button[aria-label="编辑并再次发送"]')?.click()`);
    await waitFor(`document.querySelector(".message-editor-input") != null && document.querySelector(".message-editor-send")?.disabled === false`);
    await cdp.eval(`(() => {
      const ta = document.querySelector(".message-editor-input");
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    })()`);
    await cdp.pressEnter({ ctrl: true });
    await cdp.send("Input.insertText", { text: "第二行编辑" });
    const editText = await cdp.eval(`document.querySelector(".message-editor-input")?.value`);
    assert.equal(editText, "可编辑的历史消息\n第二行编辑", "Enter 发送模式下历史编辑框按 Ctrl+Enter 应插入换行而不提交");
    assert.equal(mock.state.editRequests.length, 0);
    // 审查回归：历史编辑框 readOnly 时按 Ctrl+Enter 不得经 setRangeText 绕过只读篡改文本
    await cdp.eval(`document.querySelector(".message-editor-input").readOnly = true`);
    await cdp.pressEnter({ ctrl: true });
    const readOnlyEditText = await cdp.eval(`document.querySelector(".message-editor-input")?.value`);
    assert.equal(readOnlyEditText, "可编辑的历史消息\n第二行编辑", "只读态按 Ctrl+Enter 不得绕过 readOnly 插入换行");
    await cdp.eval(`document.querySelector(".message-editor-input").readOnly = false`);
    await cdp.pressEnter();
    await waitFor(`document.querySelector(".message-editor-input") == null`);
    assert.equal(mock.state.editRequests.length, 1, "Enter 发送模式下历史编辑框按纯 Enter 应提交");
    assert.equal(mock.state.editRequests[0].prompt, "可编辑的历史消息\n第二行编辑");

    // 8) 连接旧服务（缺少 sendShortcut / sessionSendMode 能力）：设置页两行禁用并展示升级提示
    mock.state.capabilities.sendShortcut = false;
    mock.state.capabilities.sessionSendMode = false;
    await cdp.send("Page.navigate", { url: "about:blank" });
    await waitFor(`location.href === "about:blank"`);
    await cdp.send("Page.navigate", { url: `${mock.origin}/#thread=thread-opt-1` });
    await waitFor(`document.querySelector("main.conversation")?.dataset.threadId === "thread-opt-1" && document.getElementById("appearance-button") != null`);
    await openSettingsPage();
    const legacyState = await cdp.eval(`({
      shortcutDisabled: document.querySelector("#appearance-send-shortcut-slot .ui-segmented")?.getAttribute("aria-disabled"),
      modeDisabled: document.querySelector("#appearance-send-mode-slot .ui-segmented")?.getAttribute("aria-disabled"),
      shortcutHint: document.getElementById("appearance-send-shortcut-hint")?.textContent?.trim(),
      modeHint: document.getElementById("appearance-send-mode-hint")?.textContent?.trim(),
    })`);
    assert.equal(legacyState.shortcutDisabled, "true");
    assert.equal(legacyState.modeDisabled, "true");
    assert.equal(legacyState.shortcutHint, "当前服务版本暂不支持切换，请更新服务。");
    assert.equal(legacyState.modeHint, "当前服务版本暂不支持切换，请更新服务。");

    assert.deepEqual(cdp.exceptions, [], `页面运行期间不得抛出未捕获异常: ${cdp.exceptions.join("; ")}`);
  } finally {
    await browser.close();
    await mock.close();
  }
});
