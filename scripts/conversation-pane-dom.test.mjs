// 真实无头 Chromium 浏览器交互回归测试（直接加载原生 ES Module 与真实 style.css，零打包器、零额外依赖）。
// 覆盖指针事件序列（pointerdown → mouseup → click）、Top Layer popover、Esc 焦点隔离、持久/临时侧边回收与连接去重。
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import crypto from "node:crypto";
import http from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";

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

async function findChromiumExecutable() {
  return findHeadlessBrowserExecutable();
}

class CdpClient {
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
      if (msg.method) {
        const listeners = this.eventListeners.get(msg.method);
        if (listeners) {
          for (const handler of [...listeners]) {
            handler(msg.params || {});
          }
        }
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
    this.ws.addEventListener("close", () => {
      const err = new Error("CDP WebSocket closed");
      for (const { reject } of this.pending.values()) {
        reject(err);
      }
      this.pending.clear();
      const closeListeners = this.eventListeners.get("__close__");
      if (closeListeners) {
        for (const handler of [...closeListeners]) {
          handler(err);
        }
      }
    });
  }

  on(method, handler) {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(handler);
  }

  off(method, handler) {
    const set = this.eventListeners.get(method);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) this.eventListeners.delete(method);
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

  /**
   * 导航至目标 URL 并严格等待新文档提交（Page.frameNavigated 匹配 loaderId）且触发 Page.loadEventFired 后再返回，
   * 避免复用页面的子测试在旧文档尚未卸载时误命中残留 DOM（ARCH-R29 并发竞态根因修复）。
   */
  async navigateAndWaitLoad(url, timeoutMs = 15000, _fromBlank = false) {
    const result = await new Promise((resolve, reject) => {
      const events = [];
      let navResult = null;
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        this.off("Page.frameNavigated", onFrameNavigated);
        this.off("Page.loadEventFired", onLoadEventFired);
        this.off("__close__", onClose);
      };

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };

      const checkDone = () => {
        if (!navResult?.loaderId) return;
        const navIdx = events.findIndex(item => item.type === "nav" && item.frameId === navResult.frameId && item.loaderId === navResult.loaderId);
        if (navIdx < 0) return;
        if (events.some((item, idx) => idx > navIdx && item.type === "load")) {
          finish(resolve, navResult);
        }
      };

      const onFrameNavigated = params => {
        if (params?.frame && !params.frame.parentId) {
          events.push({ type: "nav", frameId: params.frame.id, loaderId: params.frame.loaderId });
          checkDone();
        }
      };

      const onLoadEventFired = () => {
        events.push({ type: "load" });
        checkDone();
      };

      const onClose = err => {
        finish(reject, err || new Error(`CDP WebSocket closed during Page.navigate(${url})`));
      };

      const timer = setTimeout(() => {
        finish(reject, new Error(`CDP timeout waiting for Page.loadEventFired: ${url}`));
      }, timeoutMs);

      // 必须在发送 Page.navigate 之前注册事件监听，避免漏掉快速加载的 frameNavigated / loadEventFired。
      this.on("Page.frameNavigated", onFrameNavigated);
      this.on("Page.loadEventFired", onLoadEventFired);
      this.on("__close__", onClose);

      this.send("Page.navigate", { url }).then(
        res => {
          navResult = res;
          if (navResult?.errorText) {
            finish(reject, new Error(`Page.navigate failed (${url}): ${navResult.errorText}`));
            return;
          }
          if (!navResult?.loaderId) {
            finish(resolve, navResult);
            return;
          }
          checkDone();
        },
        err => finish(reject, err),
      );
    });

    if (!result?.loaderId && !_fromBlank && url !== "about:blank") {
      // 同文档锚点导航不会产生新 loaderId；经 about:blank 卸载旧文档后再重载目标页。
      await this.navigateAndWaitLoad("about:blank", timeoutMs, true);
      return this.navigateAndWaitLoad(url, timeoutMs, true);
    }
    return result;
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
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, w: rect.width, h: rect.height };
    })()`);
    assert.ok(box && box.w > 0 && box.h > 0, `待点击元素不可见或不存在：${selector}`);
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, button: "none" });
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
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
    const err = new Error("CDP client closed");
    for (const { reject } of this.pending.values()) {
      reject(err);
    }
    this.pending.clear();
    try {
      this.ws.close();
    } catch {}
  }
}

async function waitForCondition(cdp, condition, { timeoutMs = 6000, onTimeout = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = typeof condition === "function" ? await condition() : await cdp.eval(condition);
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  if (typeof onTimeout === "function") {
    throw new Error(await onTimeout());
  }
  const label = typeof condition === "function" ? condition.toString() : String(condition);
  throw new Error(`等待真实页面条件超时：${label}\nexceptions=${JSON.stringify(cdp.exceptions)}`);
}

async function waitTwoFrames(cdp) {
  await cdp.eval(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
}

function buildTestHarnessHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>ConversationPane Real DOM Harness</title>
  <link rel="stylesheet" href="/style.css">
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; }
    .test-shell { display: grid; grid-template-columns: 360px 1fr; height: 100vh; }
    .test-main { padding: 12px; border-right: 1px solid #333; display: flex; flex-direction: column; gap: 8px; }
    .workspace-reader { display: flex; flex-direction: column; height: 100vh; position: relative; }
    .workspace-reader-toolbar { height: 40px; display: flex; align-items: center; gap: 8px; padding: 0 8px; border-bottom: 1px solid #333; }
    .workspace-reader-body { flex: 1; min-height: 0; display: flex; flex-direction: column; position: relative; }
    .conversation-pane { flex: 1; min-height: 0; display: flex; flex-direction: column; }
  </style>
</head>
<body>
  <div id="app">
    <div class="workspace test-shell">
      <section class="test-main">
        <div id="messages"></div>
        <button id="model-button" type="button">主模型</button>
        <div id="model-settings" hidden></div>
        <div id="skill-menu" hidden></div>
        <div id="prompt" contenteditable="true"></div>
      </section>
      <aside class="workspace-reader" id="test-reader-dock">
        <header class="workspace-reader-toolbar">
          <button type="button" class="workspace-reader-tab-select" id="test-non-pane-tab">文件标签</button>
        </header>
        <div class="workspace-reader-body" id="side-pane-host"></div>
      </aside>
    </div>
  </div>
  <script type="module">
    import { registerActions } from "/core/actions.js";
    import { setConnected, setSession } from "/core/state.js";
    import { registerMainConversationPane } from "/core/pane-registry.js";
    import { registerAppMenuCloser } from "/ui/popup.js";
    import { closeComposerMenus, installComposerMenuViewportListeners } from "/features/composer/composer-menus.js";
    import { installGlobalInputHandlers } from "/features/global-input.js";
    import { createSessionPanel } from "/features/conversation/conversation-pane.js";
    import { createSessionComposer } from "/features/composer/session-composer.js";
    import { getOpenOverlaySnapshot } from "/core/overlay-coordinator.js";
    import { ingestBackgroundThreadEvent } from "/features/conversation/live-ingest.js";
    import { getLiveThreadStore, removeLiveThreadStore } from "/features/conversation/live-store.js";
    import { privateInputScope } from "/features/session/capabilities.js";
    import { setRelatedSessionView } from "/features/session/related-state.js";
    import { renderQueueArea } from "/features/queue/queue.js";

    const counters = {
      mainStops: 0,
      mainReturns: 0,
      compactions: 0,
      tabStates: [],
    };

    registerActions({
      applyQueuedSendResult: () => {},
      closeComposerMenus,
      loadModels: async () => {},
      loadPaneSkillChoices: async () => [],
      loadSidebar: async () => {},
      loadSkillChoices: async () => {},
      refreshSkillCatalog: async () => {},
      receiveSharedSettings: () => {},
      saveSharedSettings: async () => {},
      syncSharedSettings: async () => {},
      messageEditor: () => {},
      mutate: async () => ({ ok: true }),
      receive: () => {},
      reconnectChangedAuthorization: async () => {},
      reloadThread: async () => {},
      renderApprovals: () => {},
      renderItem: () => document.createElement("div"),
      renderMessages: () => {},
      renderQueueArea,
      renderQueuedEditRecoveryControls: () => {},
      renderSidebar: () => {},
      requireAuthentication: () => {},
      resolvePending: async () => {},
      retryConnectionRecovery: async () => {},
      scheduleMessages: () => {},
      scheduleStreamItemUpdate: () => {},
      selectThread: async () => {},
      shell: () => {},
      showWelcome: () => {},
      startNewChat: () => {},
      updateComposer: () => {},
    });

    registerAppMenuCloser(closeComposerMenus);
    installComposerMenuViewportListeners();
    installGlobalInputHandlers();

    const testSession = {
      device: { id: "dev-browser-test", createdAtMs: 1 },
      readOnly: false,
      serviceConnected: true,
      capabilities: {
        compact: true,
        scheduledMessages: true,
        serviceFastMode: true,
        releaseExternalHolders: true,
        sideThreads: true,
        subagents: true,
      },
    };
    setSession(testSession);
    const testScope = privateInputScope(testSession);
    setConnected(true);
    // 注册只读主面板桩并放入活跃 computer-use 轮次，用于验证右侧按 Esc 是否误触主会话中断
    const mainStubState = {
      threadId: "main-thread-1",
      bindingEpoch: 1,
      bindingToken: "main-dom-stub-1",
      creating: false,
      thread: { id: "main-thread-1", status: { type: "active" }, capabilities: { compact: true } },
      turns: new Map([["turn-cua", {
        id: "turn-cua",
        status: "inProgress",
        items: [{ id: "item-cua", type: "mcpToolCall", server: "computer-use", status: "inProgress" }],
      }]]),
      transcriptEvents: new Map(),
      renderedItems: new Map(),
      renderedTurns: new Map(),
      turnVersions: new Map(),
      itemVersions: new Map(),
      turnFieldVersions: new Map(),
      partialItems: new Set(),
      sessionPlan: null,
      claudeOrder: null,
      claudeOrderVersion: 0,
      historyInitialized: true,
      historyError: "",
      transcriptChecking: false,
      threadMissing: false,
      threadMissingChecking: false,
      threadReadFailed: false,
      threadReadVersion: 1,
      followMessages: true,
      historyScrollTop: 0,
      historyLoading: false,
      historyLoadingOlder: false,
      historyLoadingTurnId: null,
      historyLoadingVersion: -1,
      historyAutoFailed: false,
      latestHistoryReadFailed: false,
      messageVersion: 1,
      statusVersion: 0,
      tokenUsageVersion: 0,
      goalVersion: 0,
      queueVersion: 0,
      questionVersion: 0,
      fastModeVersion: 0,
      knownTurnCount: 1,
      sideHistoryVersion: 0
    };
    registerMainConversationPane({
      id: "main-dom-stub",
      mode: "main",
      disposed: false,
      threadId: "main-thread-1",
      state: mainStubState,
      isVisible: () => true,
      isDisposed: () => false
    });

    // 拦截主会话 stopGeneration / returnToParentSession 探测（验证 Esc 穿透）
    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input?.url || "";
      if (url.includes("/api/action/stop")) counters.mainStops++;
      return origFetch(input, init);
    };

    const host = document.getElementById("side-pane-host");
    let activePane = null;
    const extraPanes = [];

    function disposeExtraPanes() {
      while (extraPanes.length) {
        const { pane, wrapper } = extraPanes.pop();
        pane.dispose();
        wrapper.remove();
      }
    }

    async function mountSidePane({ threadId, title = "侧边测试会话", ephemeral = false, clearStore = true } = {}) {
      disposeExtraPanes();
      if (activePane) {
        activePane.dispose();
        activePane = null;
      }
      if (clearStore) removeLiveThreadStore(testScope, threadId);
      host.replaceChildren();
      counters.tabStates = [];
      activePane = createSessionPanel({
        container: host,
        mode: "side",
        threadId,
        parentThreadId: "main-thread-1",
        initialTitle: title,
        initialState: { title, ephemeral },
        callbacks: {
          onStateChange: next => counters.tabStates.push(next),
        },
        mountComposer: createSessionComposer,
      });
      activePane.setVisible(true);
      activePane.open();
      return activePane.id;
    }

    async function mountExtraPane({ threadId, mode = "side", title = "兄弟面板", ephemeral = false, passComposerEvenIfReadOnly = false } = {}) {
      const wrapper = document.createElement("div");
      wrapper.className = "extra-pane-wrapper extra-pane--" + mode;
      wrapper.style.cssText = "flex:1;min-height:0;display:flex;flex-direction:column;border-top:1px solid #333;";
      host.append(wrapper);
      const pane = createSessionPanel({
        container: wrapper,
        mode,
        threadId,
        parentThreadId: "main-thread-1",
        initialTitle: title,
        initialState: { title, ephemeral },
        mountComposer: (mode !== "subagent" || passComposerEvenIfReadOnly) ? createSessionComposer : null,
      });
      pane.setVisible(true);
      pane.open();
      extraPanes.push({ pane, wrapper });
      return pane.id;
    }

    const quadPanels = new Map();
    async function mountQuadPanels() {
      disposeExtraPanes();
      if (activePane) { activePane.dispose(); activePane = null; }
      for (const { pane, wrapper } of quadPanels.values()) {
        pane.dispose();
        wrapper.remove();
      }
      quadPanels.clear();
      host.replaceChildren();
      host.style.display = "grid";
      host.style.gridTemplateColumns = "1fr 1fr";
      host.style.gridTemplateRows = "1fr 1fr";
      host.style.gap = "6px";

      const specs = [
        { slot: "A", mode: "main", threadId: "side-persistent-1", title: "主视图 Session1", ephemeral: false },
        { slot: "B", mode: "side", threadId: "side-persistent-2", title: "侧边 Session2", ephemeral: false },
        { slot: "C", mode: "side", threadId: "side-persistent-1", title: "侧边同源 Session1", ephemeral: false },
        { slot: "D", mode: "subagent", threadId: "agent-readonly-3", title: "只读子智能体 Session3", ephemeral: false },
      ];
      for (const spec of specs) {
        removeLiveThreadStore(testScope, spec.threadId);
        const wrapper = document.createElement("div");
        wrapper.dataset.quadSlot = spec.slot;
        wrapper.style.cssText = "min-height:0;min-width:0;display:flex;flex-direction:column;border:1px solid #444;overflow:hidden;";
        host.append(wrapper);
        // 故意对全部 4 个面板（含 D: subagent）传入 createSessionComposer，验证工厂按能力硬隔离只读面板
        const pane = createSessionPanel({
          container: wrapper,
          mode: spec.mode,
          threadId: spec.threadId,
          parentThreadId: "main-thread-1",
          initialTitle: spec.title,
          initialState: { title: spec.title, ephemeral: spec.ephemeral },
          mountComposer: createSessionComposer,
        });
        pane.setVisible(true);
        pane.open();
        quadPanels.set(spec.slot, { pane, wrapper });
      }
      return [...quadPanels.keys()];
    }

    function disposeQuadSlot(slot) {
      const entry = quadPanels.get(slot);
      if (!entry) return false;
      entry.pane.dispose();
      entry.wrapper.remove();
      quadPanels.delete(slot);
      return true;
    }

    window.__paneTest = {
      counters,
      mountSidePane,
      mountExtraPane,
      disposeExtraPanes,
      mountQuadPanels,
      disposeQuadSlot,
      getQuadPanel: slot => quadPanels.get(slot)?.pane || null,
      getOverlaySnapshot: () => getOpenOverlaySnapshot(),
      getPane: () => activePane,
      getExtraPanes: () => extraPanes.map(item => item.pane),
      setRelatedView: view => setRelatedSessionView(view),
      dispatchSideIdleReleased: ({ threadId, ephemeral }) => {
        const ev = { method: "remote/sideIdleReleased", params: { threadId, ephemeral } };
        ingestBackgroundThreadEvent(testScope, ev, ev.params, { selectedId: "main-thread-1" });
        activePane?.handleEvent?.(ev, ev.params);
      },
      getLiveStore: threadId => getLiveThreadStore(testScope, threadId),
      readPaneDomState: () => {
        if (!activePane) return null;
        const form = activePane.root.querySelector("form.composer");
        const expiredBanner = activePane.root.querySelector(".side-thread-expired-banner");
        const addBtn = activePane.root.querySelector(".composer-add-button");
        const popup = document.getElementById("active-popup");
        const goalBadge = activePane.root.querySelector(".composer-goal-chip, .goal-mode-chip, [data-goal-mode], .prompt-goal-chip");
        const placeholderTitle = activePane.root.querySelector(".ui-state-title")?.textContent?.trim() || "";
        const openDialog = document.querySelector("dialog[open]");
        return {
          threadId: activePane.threadId,
          isReadOnly: activePane.isReadOnly(),
          formHidden: form ? form.hidden : null,
          expiredBannerHidden: expiredBanner ? expiredBanner.hidden : null,
          expiredTitle: expiredBanner?.querySelector("strong")?.textContent?.trim() || "",
          hasAddBtn: !!addBtn,
          popupOpen: !!popup,
          dialogOpen: !!openDialog,
          popupItems: popup ? [...popup.querySelectorAll("button.popup-option")].map(btn => ({
            text: btn.textContent.trim(),
            disabled: btn.disabled,
            hasSvgPath: !!btn.querySelector("svg path, svg rect, svg circle, svg polyline, svg line, svg polygon"),
          })) : [],
          turnsCount: activePane.state.turns.size,
          placeholderTitle,
        };
      },
    };
    window.__paneTestReady = true;
  </script>
</body>
</html>`;
}

async function startHarnessServer() {
  const apiHits = [];
  const mockState = {
    threads: new Map(),
    threadResponseOverride: null,
    historyResponseOverride: null,
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/__test__/pane-dom-harness.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildTestHarnessHtml());
      return;
    }
    if (reqUrl.pathname.startsWith("/api/")) {
      let bodyText = "";
      for await (const chunk of req) bodyText += chunk.toString("utf8");
      const body = bodyText ? JSON.parse(bodyText) : {};
      apiHits.push({ path: reqUrl.pathname, body });

      if (reqUrl.pathname === "/api/read/thread") {
        if (mockState.threadResponseOverride) {
          const override = typeof mockState.threadResponseOverride === "function" ? mockState.threadResponseOverride(body) : mockState.threadResponseOverride;
          res.writeHead(override.status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(override.body));
          return;
        }
        const t = mockState.threads.get(body.threadId);
        if (!t) {
          res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ message: `unknown thread: ${body.threadId}` }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ thread: t }));
        return;
      }
      if (reqUrl.pathname === "/api/read/history") {
        if (mockState.historyResponseOverride) {
          const override =
            typeof mockState.historyResponseOverride === "function" ? mockState.historyResponseOverride(body) : mockState.historyResponseOverride;
          res.writeHead(override.status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(override.body));
          return;
        }
        const t = mockState.threads.get(body.threadId);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "turn-1",
                status: "completed",
                items: [{ id: "item-1", type: "agentMessage", status: "completed", text: "你好，侧边会话已就绪。" }],
              },
            ],
            turnIds: ["turn-1"],
            nextCursor: null,
            sideHistoryVersion: 1,
            ephemeral: t?.ephemeral === true,
          }),
        );
        return;
      }
      if (reqUrl.pathname === "/api/read/scheduledMessages") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ messages: [], revision: 0 }));
        return;
      }
      if (reqUrl.pathname === "/api/read/models") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ models: [], defaults: {} }));
        return;
      }
      if (reqUrl.pathname === "/api/read/skills") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ skills: [] }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    await serveHarnessStaticAsset(res, reqUrl.pathname, {
      assetRoot,
      mimeTypes: MIME_TYPES,
      notFoundBody: "Not found",
    });
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, origin: `http://127.0.0.1:${port}`, apiHits, mockState };
}

let sharedBrowserExe = null;
let sharedBrowser = null;

// 同一浏览器进程内按独立隔离页面顺序执行各顶层用例，避免多个焦点敏感用例（UI-003/UI-006/网络探测）在同一浏览器窗口内争抢激活态触发 window.blur。
describe("conversation-pane-dom", () => {
  before(async () => {
    sharedBrowserExe = await findChromiumExecutable();
    if (!sharedBrowserExe) return;
    sharedBrowser = await launchHeadlessBrowserProcess({
      executablePath: sharedBrowserExe,
      prefix: "elves-pane-dom-test-",
      windowSize: "1280,860",
    });
  });

  after(async () => {
    if (!sharedBrowser) return;
    const target = sharedBrowser;
    sharedBrowser = null;
    await target.close();
  });

  async function openIsolatedBrowserPage({ width = 1280, height = 860 } = {}) {
    const page = await sharedBrowser.openIsolatedPage();
    const cdp = new CdpClient(page.pageWsUrl);
    try {
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
    } catch (err) {
      cdp.close();
      await page.close();
      throw err;
    }

    return {
      cdp,
      async close() {
        cdp.close();
        await page.close();
      },
    };
  }

  test("真实浏览器交互回归：侧边 + 弹层点击/收起、持久侧边回收、Esc 隔离、连接去重与缺失重查", async t => {
    if (!sharedBrowser) {
      t.skip("当前环境未检测到 Chrome / Edge / Chromium，跳过真实浏览器交互回归");
      return;
    }

    const { server, origin, apiHits, mockState } = await startHarnessServer();
    const browser = await openIsolatedBrowserPage();
    try {
      const { cdp } = browser;
      await cdp.navigateAndWaitLoad(`${origin}/__test__/pane-dom-harness.html`);
      assert.equal(await cdp.eval("window.__paneTestReady === true"), true, `测试页 ES Module 应加载完成，异常：${cdp.exceptions.join(" | ")}`);

      mockState.threads.set("side-persistent-1", {
        id: "side-persistent-1",
        title: "持久侧边测试",
        viewKind: "side",
        ephemeral: false,
        status: { type: "idle" },
        capabilities: { compact: true, goalComposer: true },
        model: "gpt-5.4",
        reasoningEffort: "medium",
      });
      mockState.threads.set("side-persistent-2", {
        id: "side-persistent-2",
        title: "独立会话二",
        viewKind: "side",
        ephemeral: false,
        status: { type: "idle" },
        capabilities: { compact: true, goalComposer: true },
        model: "gpt-5.4",
        reasoningEffort: "high",
      });
      mockState.threads.set("agent-readonly-3", {
        id: "agent-readonly-3",
        title: "只读子智能体三",
        viewKind: "subagent",
        ephemeral: false,
        status: { type: "idle" },
        capabilities: { compact: false, goalComposer: false },
        model: "gpt-5.4",
        reasoningEffort: "medium",
      });
      mockState.threads.set("side-ephemeral-1", {
        id: "side-ephemeral-1",
        title: "临时侧边测试",
        viewKind: "side",
        ephemeral: true,
        status: { type: "idle" },
        capabilities: { compact: true, goalComposer: false },
        model: "gpt-5.4",
        reasoningEffort: "medium",
      });

      const paneSettledExpr = paneExpr => `(() => {
      const pane = ${paneExpr};
      if (!pane || pane.hasInFlightRead() || pane.state.threadMissingChecking) return false;
      return Boolean(pane.state.historyInitialized || pane.state.threadMissing || pane.state.threadReadFailed);
    })()`;
      const mountSidePaneAndWait = async options => {
        await cdp.eval(`window.__paneTest.mountSidePane(${JSON.stringify(options)})`);
        await waitForCondition(cdp, paneSettledExpr("window.__paneTest.getPane()"));
      };
      const mountExtraPaneAndWait = async options => {
        await cdp.eval(`window.__paneTest.mountExtraPane(${JSON.stringify(options)})`);
        await waitForCondition(cdp, paneSettledExpr("window.__paneTest.getExtraPanes().at(-1)"));
      };
      const mountQuadPanelsAndWait = async () => {
        await cdp.eval(`window.__paneTest.mountQuadPanels()`);
        await waitForCondition(
          cdp,
          `["A", "B", "C", "D"].every(slot => {
          const pane = window.__paneTest.getQuadPanel(slot);
          if (!pane || pane.hasInFlightRead() || pane.state.threadMissingChecking) return false;
          return Boolean(pane.state.historyInitialized || pane.state.threadMissing || pane.state.threadReadFailed);
        })`,
        );
      };

      await t.test("1. [R19 P0] 鼠标点击侧边 + 弹层菜单项必须真实生效，再次点击 + 按钮必须收起弹层", async () => {
        await mountSidePaneAndWait({ threadId: "side-persistent-1", ephemeral: false });
        const before = await cdp.eval("window.__paneTest.readPaneDomState()");
        assert.equal(before.formHidden, false);
        assert.equal(before.hasAddBtn, true);

        // 首次真实鼠标点击 + 按钮展开弹层
        await cdp.clickSelector(".conversation-pane--side .composer-add-button");
        const opened = await waitForCondition(
          cdp,
          `(() => {
        const s = window.__paneTest.readPaneDomState();
        return s?.popupOpen ? s : null;
      })()`,
        );
        assert.equal(opened.popupOpen, true, "点击 + 按钮必须展开 #active-popup");
        const compactItem = opened.popupItems.find(item => item.text.includes("压缩上下文"));
        assert.ok(compactItem, "侧边 + 菜单应包含压缩上下文选项");
        assert.equal(compactItem.hasSvgPath, true, "压缩上下文菜单项图标必须是已注册的非空 SVG");

        // 真实鼠标点击弹层中的「目标模式」菜单项，验证 pointerdown 不提前销毁弹层导致 click 失效
        const goalIdx = opened.popupItems.findIndex(item => item.text.includes("目标模式"));
        assert.ok(goalIdx >= 0, "持久侧边 + 菜单应包含目标模式选项");
        await cdp.clickSelector(`#active-popup button.popup-option:nth-of-type(${goalIdx + 1})`);
        await waitForCondition(cdp, `window.__paneTest.readPaneDomState()?.popupOpen === false`);
        const afterGoal = await cdp.eval("window.__paneTest.readPaneDomState()");
        assert.equal(afterGoal.popupOpen, false, "点击目标模式后弹层应关闭");

        // 再次点击 + 展开弹层，验证「目标模式」已真实切换为「取消目标模式」，然后第二次点击同一 + 按钮验证能收起而非闪现重开
        await cdp.clickSelector(".conversation-pane--side .composer-add-button");
        const reopened = await waitForCondition(
          cdp,
          `(() => {
        const s = window.__paneTest.readPaneDomState();
        return s?.popupOpen ? s : null;
      })()`,
        );
        assert.equal(reopened.popupOpen, true, "应能再次打开 + 弹层");
        assert.ok(
          reopened.popupItems.some(item => item.text.includes("取消目标模式")),
          "鼠标点击目标模式菜单项后必须真实激活目标模式（菜单文案切换为取消目标模式）",
        );
        await cdp.clickSelector(".conversation-pane--side .composer-add-button");
        await waitForCondition(cdp, `window.__paneTest.readPaneDomState()?.popupOpen === false`);
        assert.equal((await cdp.eval("window.__paneTest.readPaneDomState()")).popupOpen, false, "第二次点击 + 按钮必须收起弹层而不是重开");

        // 取消目标模式后打开「定时发送」弹窗，点击弹窗内部按钮不得被 pointerdown 误关闭弹窗
        await cdp.clickSelector(".conversation-pane--side .composer-add-button");
        const openForCancel = await waitForCondition(
          cdp,
          `(() => {
        const s = window.__paneTest.readPaneDomState();
        return s?.popupOpen ? s : null;
      })()`,
        );
        const cancelGoalIdx = openForCancel.popupItems.findIndex(item => item.text.includes("取消目标模式"));
        await cdp.clickSelector(`#active-popup button.popup-option:nth-of-type(${cancelGoalIdx + 1})`);
        await waitForCondition(cdp, `window.__paneTest.readPaneDomState()?.popupOpen === false`);
        await cdp.clickSelector(".conversation-pane--side .composer-add-button");
        const openForSchedule = await waitForCondition(
          cdp,
          `(() => {
        const s = window.__paneTest.readPaneDomState();
        return s?.popupOpen ? s : null;
      })()`,
        );
        const scheduleIdx = openForSchedule.popupItems.findIndex(item => item.text.includes("定时发送"));
        assert.ok(scheduleIdx >= 0, "侧边 + 菜单应包含定时发送选项");
        await cdp.clickSelector(`#active-popup button.popup-option:nth-of-type(${scheduleIdx + 1})`);
        await waitForCondition(cdp, `window.__paneTest.readPaneDomState()?.dialogOpen === true`);
        assert.equal((await cdp.eval("window.__paneTest.readPaneDomState()")).dialogOpen, true, "点击定时发送后弹窗必须打开");
        await cdp.clickSelector("dialog[open] input");
        await waitTwoFrames(cdp);
        assert.equal((await cdp.eval("window.__paneTest.readPaneDomState()")).dialogOpen, true, "点击定时弹窗内部不得被全局 pointerdown 误关闭");
        await cdp.pressEscape();
        await waitForCondition(cdp, `window.__paneTest.readPaneDomState()?.dialogOpen === false`);
        assert.equal((await cdp.eval("window.__paneTest.readPaneDomState()")).dialogOpen, false, "按 Esc 应关闭定时弹窗");
      });

      await t.test("2. [R19 P1] 持久侧边收到 remote/sideIdleReleased 不得误判过期，临时侧边必须切入只读过期横幅", async () => {
        await mountSidePaneAndWait({ threadId: "side-persistent-1", ephemeral: false });
        await cdp.eval(`window.__paneTest.dispatchSideIdleReleased({ threadId: "side-persistent-1", ephemeral: false })`);
        const persistentAfter = await cdp.eval("window.__paneTest.readPaneDomState()");
        assert.equal(persistentAfter.isReadOnly, false, "持久侧边收到 sideIdleReleased(ephemeral:false) 必须保持可写");
        assert.equal(persistentAfter.formHidden, false, "持久侧边输入框不得被隐藏");
        assert.equal(persistentAfter.expiredBannerHidden, true, "持久侧边不得展示临时侧边已闲置退订横幅");

        await mountSidePaneAndWait({ threadId: "side-ephemeral-1", ephemeral: true });
        await cdp.eval(`window.__paneTest.dispatchSideIdleReleased({ threadId: "side-ephemeral-1", ephemeral: true })`);
        const ephemeralAfter = await cdp.eval("window.__paneTest.readPaneDomState()");
        assert.equal(ephemeralAfter.isReadOnly, true, "临时侧边收到 sideIdleReleased(ephemeral:true) 必须转为只读");
        assert.equal(ephemeralAfter.formHidden, true, "临时侧边输入框必须隐藏");
        assert.equal(ephemeralAfter.expiredBannerHidden, false, "临时侧边必须展示已闲置退订横幅");
      });

      await t.test("3. [R18] 焦点在右侧 .workspace-reader 非对话标签按钮按 Esc 不得穿透中断主会话", async () => {
        await mountSidePaneAndWait({ threadId: "side-persistent-1", ephemeral: false });
        await cdp.eval("window.__paneTest.counters.mainStops = 0;");
        await cdp.clickSelector("#test-non-pane-tab");
        await cdp.pressEscape();
        await waitTwoFrames(cdp);
        const stops = await cdp.eval("window.__paneTest.counters.mainStops");
        assert.equal(stops, 0, "右侧标签栏按 Esc 绝不能触发主会话 computer-use stop");

        // 打开侧边 + 弹层后按 Esc 必须仅收起弹层
        await cdp.clickSelector(".conversation-pane--side .composer-add-button");
        await waitForCondition(cdp, `window.__paneTest.readPaneDomState()?.popupOpen === true`);
        assert.equal((await cdp.eval("window.__paneTest.readPaneDomState()")).popupOpen, true);
        await cdp.pressEscape();
        await waitForCondition(cdp, `window.__paneTest.readPaneDomState()?.popupOpen === false`);
        assert.equal((await cdp.eval("window.__paneTest.readPaneDomState()")).popupOpen, false, "Esc 必须收起侧边打开的 + 弹层");
        assert.equal(await cdp.eval("window.__paneTest.counters.mainStops"), 0);
      });

      await t.test("4. [R15] 重复调用 setConnection(true) 不得触发侧边重复 /api/read/thread 风暴", async () => {
        await mountSidePaneAndWait({ threadId: "side-persistent-1", ephemeral: false });
        const beforeCount = apiHits.filter(hit => hit.path === "/api/read/thread").length;
        await cdp.eval(`(() => {
        const pane = window.__paneTest.getPane();
        for (let i = 0; i < 15; i++) pane.setConnection(true);
      })()`);
        // 保留 120ms 静默窗以覆盖 conversation-pane.js::handleConnectionChange 的 scheduleReload(120) 负断言窗口
        await new Promise(resolve => setTimeout(resolve, 120));
        const afterCount = apiHits.filter(hit => hit.path === "/api/read/thread").length;
        assert.equal(afterCount, beforeCount, "主区击键重复通知 setConnection(true) 不得触发任何额外 /api/read/thread 请求");
      });

      await t.test("5. [R17/R18] 缺失态点击重新检查：500 不破坏占位，临时侧边转 410 干净展示过期横幅", async () => {
        mockState.threadResponseOverride = { status: 404, body: { message: "unknown thread: side-ephemeral-1" } };
        await mountSidePaneAndWait({ threadId: "side-ephemeral-1", ephemeral: true });
        const missingState = await cdp.eval("window.__paneTest.readPaneDomState()");
        assert.match(missingState.placeholderTitle, /不存在|关闭/, "404 后应展示缺失错误占位");
        assert.equal(missingState.isReadOnly, true);

        // 重查返回 500 时，即使 history 返回 200 也不能擦除缺失占位或填入 turns
        mockState.threadResponseOverride = { status: 500, body: { message: "gateway 500" } };
        const threadHitsBefore500 = apiHits.filter(hit => hit.path === "/api/read/thread").length;
        await cdp.clickSelector(".conversation-pane--side .ui-state-block button");
        await waitForCondition(cdp, () => apiHits.filter(hit => hit.path === "/api/read/thread").length > threadHitsBefore500);
        await waitForCondition(
          cdp,
          `(() => {
        const pane = window.__paneTest.getPane();
        return Boolean(pane && !pane.hasInFlightRead() && !pane.state.threadMissingChecking);
      })()`,
        );
        const after500 = await cdp.eval("window.__paneTest.readPaneDomState()");
        assert.equal(after500.turnsCount, 0, "重查 500 后绝不能被并行 history 写入 turns");
        assert.match(after500.placeholderTitle, /不存在|关闭/, "重查 500 后必须保留缺失错误占位");
        assert.equal(after500.isReadOnly, true);

        // 再次点击重新检查返回 410（临时侧边过期）→ 必须清空缺失态并展示过期横幅、隐藏表单
        mockState.threadResponseOverride = { status: 410, body: { message: "side expired", reason: "side_thread_expired" } };
        await cdp.clickSelector(".conversation-pane--side .ui-state-block button");
        const after410 = await waitForCondition(
          cdp,
          `(() => {
        const s = window.__paneTest.readPaneDomState();
        return s?.expiredBannerHidden === false && s?.formHidden === true ? s : null;
      })()`,
        );
        assert.equal(after410.formHidden, true, "缺失重查转 410 过期后输入框必须隐藏");
        assert.equal(after410.expiredBannerHidden, false, "缺失重查转 410 过期后必须显示侧边过期横幅");
        assert.equal(after410.isReadOnly, true);
        mockState.threadResponseOverride = null;
      });

      await t.test("6. [Step 1] 同会话双面板共享 SessionModel：事件同步且单面板卸载不误释另一面板租约", async () => {
        mockState.threadResponseOverride = null;
        await mountSidePaneAndWait({ threadId: "side-persistent-1", ephemeral: false });
        await mountExtraPaneAndWait({ threadId: "side-persistent-1", mode: "side", ephemeral: false });

        const syncSnapshot = await cdp.eval(`(() => {
        const paneA = window.__paneTest.getPane();
        const paneB = window.__paneTest.getExtraPanes()[0];
        // 仅向 paneA 注入一条 thread/name/updated 事件，验证经 SessionModel pub/sub 自动广播给同会话 paneB
        paneA.handleEvent({ method: "thread/name/updated", params: { threadId: "side-persistent-1", threadName: "双面板同步标题" } });
        const diagBeforeA = paneA.getDiagnostics();
        const diagBeforeB = paneB.getDiagnostics();
        const titleB = paneB.state.thread?.title || "";
        // 销毁 paneB，验证租约仅移除 paneB，paneA 仍持有有效租约且继续工作
        window.__paneTest.disposeExtraPanes();
        const diagAfterA = paneA.getDiagnostics();
        return {
          leasesBefore: diagBeforeA.leases,
          sameLeaseView: diagBeforeA.leases.length === diagBeforeB.leases.length,
          titleB,
          leasesAfter: diagAfterA.leases,
          paneAId: paneA.id,
          paneBId: paneB.id,
          paneADisposed: paneA.disposed,
        };
      })()`);

        assert.equal(syncSnapshot.leasesBefore.length, 2, "同会话双面板应各自持有独立租约");
        assert.equal(syncSnapshot.sameLeaseView, true);
        assert.equal(syncSnapshot.titleB, "双面板同步标题", "paneA 的会话状态更新必须经 SessionModel 广播同步给同会话 paneB");
        assert.deepEqual(syncSnapshot.leasesAfter, [syncSnapshot.paneAId], "关闭 paneB 后必须只释放 paneB 租约，保留 paneA 租约");
        assert.equal(syncSnapshot.paneADisposed, false);
        assert.equal(cdp.exceptions.length, 0, `全程不得产生浏览器未捕获异常：${cdp.exceptions.join(" | ")}`);
      });

      await t.test("发送计时在真实队列移除与用户消息 DOM 渲染后上报，后端未知时不伪造可见", async () => {
        await mountSidePaneAndWait({ threadId: "side-persistent-1" });
        const observed = await cdp.eval(`(async () => {
        const { beginSendTiming } = await import("/features/composer/send-timing.js");
        const pane = window.__paneTest.getPane();
        pane.state.thread.queuedMessages = [{ id: "timing-queue", prompt: "诊断敏感正文不得上报" }];
        pane.renderQueueArea();
        const timer = beginSendTiming({ action: "steerQueued", backend: "codex", threadId: pane.threadId, viewRoot: pane.root });
        window.__lastSendTiming = timer;
        timer.setContext({ requestId: "dom-steer-timing", messageId: "timing-queue", clientUserMessageId: "timing-user" });
        timer.setContext({ outcome: "pending" });
        timer.flush();
        const pending = timer.snapshot();
        pane.state.thread.queuedMessages = [];
        pane.renderQueueArea();
        pane.state.turns.set("timing-turn", { id: "timing-turn", status: "inProgress",
          items: [{ id: "timing-item", clientId: "timing-user", type: "userMessage",
            content: [{ type: "text", text: "诊断敏感正文不得上报" }] }] });
        pane.renderMessages();
        const mounted = timer.snapshot();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return { pending, mounted,
          mountedNode: !!pane.root.querySelector('[data-key="timing-turn:timing-item"]') };
      })()`);
        const painted = await waitForCondition(
          cdp,
          `(() => {
        const snap = window.__lastSendTiming?.snapshot?.();
        return Number.isFinite(snap?.totalToVisibleMs) ? snap : null;
      })()`,
        );
        const reports = await waitForCondition(cdp, () => {
          const list = apiHits.filter(hit => hit.path === "/api/diagnostics/send-timing" && hit.body.requestId === "dom-steer-timing");
          return list.some(hit => hit.body.reportPhase === "receipt") && list.some(hit => Number.isFinite(hit.body.totalToVisibleMs)) ? list : null;
        });
        assert.equal(observed.pending.totalToVisibleMs, undefined);
        assert.equal(observed.mountedNode, true);
        assert.ok(Number.isFinite(observed.mounted.totalToQueueRemovedMs));
        assert.ok(Number.isFinite(observed.mounted.totalToRenderedMs));
        assert.equal(observed.mounted.totalToVisibleMs, undefined);
        assert.ok(painted.totalToVisibleMs >= observed.mounted.totalToRenderedMs);
        assert.ok(reports.some(hit => hit.body.reportPhase === "receipt"));
        assert.ok(reports.some(hit => Number.isFinite(hit.body.totalToVisibleMs)));
        assert.ok(reports.length <= 2, "正常引导的回执及最终渲染最多两条，不单独上报队列/DOM/绘制阶段");
        assert.ok(!reports.some(hit => hit.body.reportPhase === "started"));
        assert.ok(!JSON.stringify(reports).includes("诊断敏感正文不得上报"));
      });

      await t.test("Codex 普通发送的服务端队列 ID 与客户端 ID 不同时仍记录真实队列显示", async () => {
        await mountSidePaneAndWait({ threadId: "side-persistent-1" });
        const observed = await cdp.eval(`(async () => {
        const { beginSendTiming } = await import("/features/composer/send-timing.js");
        const pane = window.__paneTest.getPane();
        const timer = beginSendTiming({ action: "send", backend: "codex", threadId: pane.threadId, viewRoot: pane.root });
        window.__lastSendTiming = timer;
        timer.setContext({ requestId: "dom-queued-timing", messageId: "server-queue-timing",
          clientUserMessageId: "client-queue-timing", outcome: "queued" });
        timer.markAccepted();
        timer.flush();
        pane.state.thread.queuedMessages = [{ id: "server-queue-timing", clientUserMessageId: "client-queue-timing",
          prompt: "排队敏感正文不得上报" }];
        pane.renderQueueArea();
        const mounted = timer.snapshot();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return { mounted,
          queueVisible: !!pane.root.querySelector('[data-message-id="server-queue-timing"]') };
      })()`);
        const painted = await waitForCondition(
          cdp,
          `(() => {
        const snap = window.__lastSendTiming?.snapshot?.();
        return Number.isFinite(snap?.totalToVisibleMs) ? snap : null;
      })()`,
        );
        const reports = await waitForCondition(cdp, () => {
          const list = apiHits.filter(hit => hit.path === "/api/diagnostics/send-timing" && hit.body.requestId === "dom-queued-timing");
          return list.some(hit => hit.body.reportPhase === "receipt") && list.some(hit => hit.body.reportPhase === "rendered") ? list : null;
        });
        assert.equal(observed.queueVisible, true);
        assert.ok(Number.isFinite(observed.mounted.totalToRenderedMs));
        assert.equal(observed.mounted.totalToVisibleMs, undefined);
        assert.equal(observed.mounted.visualTarget, "queue");
        assert.ok(painted.totalToVisibleMs >= observed.mounted.totalToRenderedMs);
        assert.deepEqual(reports.map(hit => hit.body.reportPhase).sort(), ["receipt", "rendered"]);
        assert.ok(!JSON.stringify(reports).includes("排队敏感正文不得上报"));
      });

      await t.test("7. [Step 3 终极验收] 4 面板同屏（Main A + Side B + 同源 Side C + 只读 Subagent D）共享工厂全链路验证", async () => {
        mockState.threadResponseOverride = null;
        await mountQuadPanelsAndWait();
        const sendHitsBefore = apiHits.filter(hit => hit.path === "/api/action/send" || hit.path === "/api/action/stop").length;

        // 1) 同源同步 + 跨会话严格隔离：仅向 Panel A (Session 1) 推送标题更新，Panel C (Session 1) 必须同步，Panel B / D 不受串扰
        const syncResult = await cdp.eval(`(() => {
        const A = window.__paneTest.getQuadPanel("A");
        const B = window.__paneTest.getQuadPanel("B");
        const C = window.__paneTest.getQuadPanel("C");
        const D = window.__paneTest.getQuadPanel("D");
        A.handleEvent({ method: "thread/name/updated", params: { threadId: "side-persistent-1", threadName: "四面板同源同步" } });
        D.handleEvent({ method: "turn/completed", params: { threadId: D.threadId, turn: { id: "turn-sub-fail", status: "failed", error: { message: "subagent failed" } } } });
        return {
          titleA: A.state.thread?.title,
          titleB: B.state.thread?.title,
          titleC: C.state.thread?.title,
          titleD: D.state.thread?.title,
          leasesS1: A.getDiagnostics().leases,
          leasesS2: B.getDiagnostics().leases,
          leasesS3: D.getDiagnostics().leases,
          aId: A.id,
          cId: C.id,
          dReadOnly: D.isReadOnly(),
          dHasForm: !!D.root.querySelector("form.composer"),
          dHasMetaBar: !!D.root.querySelector(".conversation-pane-meta"),
          dHasHeaderStateIcon: !!D.root.querySelector(".thread-state-header"),
          dWritableCap: D.capabilities.writable,
        };
      })()`);
        assert.equal(syncResult.titleA, "四面板同源同步");
        assert.equal(syncResult.titleC, "四面板同源同步", "同会话 Panel C 必须即时同步 Panel A 的会话状态更新");
        assert.equal(syncResult.titleB, "独立会话二", "不同会话 Panel B 不得被 Session 1 更新串扰");
        assert.equal(syncResult.titleD, "只读子智能体三", "只读 Panel D 不得被 Session 1 更新串扰");
        assert.equal(syncResult.leasesS1.length, 2, "Session 1 应由 Panel A 与 Panel C 各自持有独立租约");
        assert.equal(syncResult.leasesS2.length, 1);
        assert.equal(syncResult.leasesS3.length, 1);

        // 2) 只读 Subagent D：即使传入 mountComposer 也不渲染输入区，且命令/API 层硬拒绝 sendMessage / stopGeneration
        assert.equal(syncResult.dReadOnly, true);
        assert.equal(syncResult.dWritableCap, false);
        assert.equal(syncResult.dHasForm, false, "只读 subagent 面板即使传入 mountComposer 也不得渲染输入区");
        assert.equal(syncResult.dHasMetaBar, true, "只读 subagent 面板必须保留 36px 单行元信息条");
        assert.equal(syncResult.dHasHeaderStateIcon, false, "只读 subagent 顶部元信息条按 UI-001 不得渲染状态图标");
        const cmdReject = await cdp.eval(`(async () => {
        const D = window.__paneTest.getQuadPanel("D");
        return {
          send: await D.sendMessage(),
          stop: await D.stopGeneration(),
          focus: D.focusComposer(),
        };
      })()`);
        assert.deepEqual(cmdReject.send, { ok: false, rejected: true, reason: "read_only_panel" });
        assert.deepEqual(cmdReject.stop, { ok: false, rejected: true, reason: "read_only_panel" });
        assert.equal(cmdReject.focus, false);

        // 3) 多可写面板浮层/焦点/Esc 独立隔离：点击 Panel B 的 + 按钮 → 验证归属 Panel B → 按 Esc 关闭不误伤主会话或 Panel A/C
        await cdp.eval("window.__paneTest.counters.mainStops = 0;");
        await cdp.clickSelector('[data-quad-slot="B"] .composer-add-button');
        await waitForCondition(cdp, `!!document.getElementById("active-popup")`);
        const bPopup = await cdp.eval(`(() => ({
        popupOpen: !!document.getElementById("active-popup"),
        ownerIds: window.__paneTest.getOverlaySnapshot().map(o => o.ownerPaneId),
        bId: window.__paneTest.getQuadPanel("B").id,
      }))()`);
        assert.equal(bPopup.popupOpen, true, "点击 Panel B 的 + 按钮必须展开弹层");
        assert.ok(bPopup.ownerIds.includes(bPopup.bId), "展开的 + 弹层归属必须精确绑定到 Panel B");
        await cdp.pressEscape();
        await waitForCondition(cdp, `!document.getElementById("active-popup")`);
        assert.equal(await cdp.eval(`!!document.getElementById("active-popup")`), false, "按 Esc 必须收起 Panel B 弹层");
        assert.equal(await cdp.eval("window.__paneTest.counters.mainStops"), 0, "按 Esc 收起 Panel B 弹层不得误触主会话 stop");

        // 点击 Panel A 的模型按钮展开 Top Layer 模型菜单，按 Esc 干净收起
        await cdp.clickSelector('[data-quad-slot="A"] .model-button');
        await waitForCondition(cdp, `!document.querySelector('[data-quad-slot="A"] .model-settings')?.hidden`);
        assert.equal(
          await cdp.eval(`!document.querySelector('[data-quad-slot="A"] .model-settings').hidden`),
          true,
          "点击 Panel A 模型按钮必须展开 Panel A 模型菜单",
        );
        await cdp.pressEscape();
        await waitForCondition(cdp, `document.querySelector('[data-quad-slot="A"] .model-settings')?.hidden === true`);
        assert.equal(await cdp.eval(`document.querySelector('[data-quad-slot="A"] .model-settings').hidden`), true, "按 Esc 必须收起 Panel A 模型菜单");

        // 4) 单面板卸载租约与交互隔离：销毁 Panel C (Session 1) 后，Panel A 仍保有 Session 1 租约且交互完全正常
        const afterDisposeC = await cdp.eval(`(() => {
        window.__paneTest.disposeQuadSlot("C");
        const A = window.__paneTest.getQuadPanel("A");
        return {
          leasesS1: A.getDiagnostics().leases,
          aId: A.id,
          aDisposed: A.disposed,
        };
      })()`);
        assert.deepEqual(afterDisposeC.leasesS1, [afterDisposeC.aId], "销毁 Panel C 后必须只释放 C 租约并保留 Panel A 租约");
        assert.equal(afterDisposeC.aDisposed, false);
        await cdp.clickSelector('[data-quad-slot="A"] .composer-add-button');
        await waitForCondition(cdp, `!!document.getElementById("active-popup")`);
        assert.equal(await cdp.eval(`!!document.getElementById("active-popup")`), true, "销毁同源 Panel C 后，Panel A 的 + 弹层交互仍须完全正常");
        await cdp.pressEscape();
        await waitForCondition(cdp, `!document.getElementById("active-popup")`);

        // 验证全程无任何非法只读写接口请求，且浏览器零未捕获异常
        const sendHitsAfter = apiHits.filter(hit => hit.path === "/api/action/send" || hit.path === "/api/action/stop").length;
        assert.equal(sendHitsAfter, sendHitsBefore, "只读面板写拦截与 Esc 交互不得产生任何 /api/action/send 或 /api/action/stop 请求");
        assert.equal(cdp.exceptions.length, 0, `4 面板终极验收全程不得产生浏览器未捕获异常：${cdp.exceptions.join(" | ")}`);
      });
    } finally {
      mockState.threadResponseOverride = null;
      mockState.historyResponseOverride = null;
      await browser.close();
      await new Promise(resolve => server.close(resolve));
    }
  });

  // ---- 真实 index.html 端到端验收（阶段 B1：主会话面板实例 + 侧边同线程切换 + PC 与手机双宽度） ----

  function encodeWsTextFrame(text) {
    const payload = Buffer.from(text, "utf8");
    if (payload.length < 126) {
      return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
    }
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
        if (mask) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }
        if (opcode === 0x01) {
          try {
            onMessage(JSON.parse(payload.toString("utf8")));
          } catch {}
        }
      }
    };
  }

  async function startRealAppMockServer() {
    const wsClients = new Set();
    const apiLog = [];
    const state = {
      slowDelayMs: 360,
      slowStarted: 0,
      slowDelivered: 0,
      threads: new Map([
        [
          "thread-parent-1",
          {
            id: "thread-parent-1",
            title: "父主会话 A",
            backend: "codex",
            instanceId: "codex:local",
            cwd: "/workspace/demo",
            model: "gpt-5.4",
            reasoningEffort: "medium",
            status: { type: "idle" },
            hasUnreadTurn: false,
            readOnly: false,
            ephemeral: false,
            capabilities: { subagents: true, sideThreads: true, goalComposer: true, compact: true },
            turns: [
              {
                id: "p-turn-1",
                status: "completed",
                items: [
                  { id: "p-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "父会话问题" }] },
                  { id: "p-a1", type: "agentMessage", status: "completed", text: "父主会话正文 A" },
                ],
              },
            ],
          },
        ],
        [
          "thread-slow-1",
          {
            id: "thread-slow-1",
            title: "慢加载会话 S",
            backend: "codex",
            instanceId: "codex:local",
            cwd: "/workspace/demo",
            model: "gpt-5.4",
            reasoningEffort: "medium",
            status: { type: "idle" },
            hasUnreadTurn: false,
            readOnly: false,
            ephemeral: false,
            capabilities: { subagents: true, sideThreads: true },
            turns: [
              {
                id: "s-turn-1",
                status: "completed",
                items: [{ id: "s-a1", type: "agentMessage", status: "completed", text: "慢会话旧回包内容（不得串入父主会话）" }],
              },
            ],
          },
        ],
        [
          "side-shared-1",
          {
            id: "side-shared-1",
            title: "共享侧边线程 X",
            viewKind: "side",
            parentThreadId: "thread-parent-1",
            backend: "codex",
            instanceId: "codex:local",
            cwd: "/workspace/demo",
            model: "gpt-5.4",
            reasoningEffort: "medium",
            status: { type: "idle" },
            hasUnreadTurn: false,
            readOnly: false,
            ephemeral: false,
            sideHistoryVersion: 1,
            capabilities: { subagents: false, sideThreads: true, goalComposer: true, compact: true },
            turns: [
              {
                id: "side-turn-1",
                status: "completed",
                items: [
                  { id: "side-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "侧边提问" }] },
                  { id: "side-a1", type: "agentMessage", status: "completed", text: "侧边初始回复" },
                ],
              },
            ],
          },
        ],
      ]),
    };

    function buildThreadView(entry) {
      const { turns: _t, ...rest } = entry;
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
      apiLog.push({ path: pathname, body });
      if (pathname === "/api/session") {
        const sharedEnabled = state.sharedSettingsEnabled === true;
        const sharedSettings = sharedEnabled
          ? {
              revision: state.sharedSettingsRevision ?? 1,
              epoch: state.sharedSettingsEpoch || "real-app-shared-epoch-1",
              instanceRevision: state.sharedInstanceRevision ?? 0,
              stored: {},
              settings: {
                conversationWidth: 950,
                projectThreadLimit: 5,
                sessionTypes: {
                  codex: true,
                  claude: state.claudeSessionsEnabled === true,
                  antigravity: state.antigravitySessionsEnabled === true,
                },
                sessionInstances: state.sharedSessionInstances || {
                  "codex:local": true,
                  ...(state.claudeSessionsEnabled === true ? { "claude:wsl:test": true } : {}),
                  ...(state.antigravitySessionsEnabled === true ? { "antigravity:local": true } : {}),
                },
                sessionFilter: "all",
                sidebar: { mode: null, chats: null, projects: null, pinned: null, showPinned: false, prioritySort: "default" },
                newChat: state.sharedNewChat || {},
                notifications: { enabled: false, approval: true, question: true, completed: true, failed: false },
              },
            }
          : undefined;
        return {
          status: 200,
          body: {
            authenticated: true,
            readOnly: false,
            serviceConnected: true,
            ...(state.desktopTransport === true ? { transport: "desktop" } : {}),
            ...(sharedSettings ? { sharedSettings } : {}),
            device: { id: "real-app-dev-1", createdAtMs: 1700000000000 },
            capabilities: {
              serviceSideThreads: true,
              serviceSubagents: true,
              workspaceFilePreview: true,
              workspaceChangesLive: true,
              queueSendRecovery: true,
              goalComposer: true,
              ...(sharedEnabled ? { sharedSettings: true } : {}),
              claudeSessions: state.claudeSessionsEnabled === true,
              antigravitySessions: state.antigravitySessionsEnabled === true,
              promptOptimizationSettings: state.promptOptimizationSettings === true,
            },
          },
        };
      }
      if (pathname === "/api/channels") {
        return { status: 200, body: { serverId: "real-app-srv-1", channels: [] } };
      }
      if (pathname === "/api/settings/shared") {
        if (state.sharedSettingsEnabled === true) {
          if (body?.operation === "save" || body?.operation === "initialize") {
            if (body?.patch?.newChat && typeof body.patch.newChat === "object") {
              state.sharedNewChat = { ...(state.sharedNewChat || {}), ...body.patch.newChat };
            }
            state.sharedSettingsRevision = (state.sharedSettingsRevision ?? 1) + 1;
          }
          return {
            status: 200,
            body: {
              ok: true,
              snapshot: {
                revision: state.sharedSettingsRevision ?? 1,
                epoch: state.sharedSettingsEpoch || "real-app-shared-epoch-1",
                instanceRevision: state.sharedInstanceRevision ?? 0,
                stored: {},
                settings: {
                  conversationWidth: 950,
                  projectThreadLimit: 5,
                  sessionTypes: {
                    codex: true,
                    claude: state.claudeSessionsEnabled === true,
                    antigravity: state.antigravitySessionsEnabled === true,
                  },
                  sessionInstances: state.sharedSessionInstances || {
                    "codex:local": true,
                    ...(state.claudeSessionsEnabled === true ? { "claude:wsl:test": true } : {}),
                    ...(state.antigravitySessionsEnabled === true ? { "antigravity:local": true } : {}),
                  },
                  sessionFilter: "all",
                  sidebar: { mode: null, chats: null, projects: null, pinned: null, showPinned: false, prioritySort: "default" },
                  newChat: state.sharedNewChat || {},
                  notifications: { enabled: false, approval: true, question: true, completed: true, failed: false },
                },
              },
            },
          };
        }
        return {
          status: 200,
          body: {
            epoch: 1,
            settings: state.claudeSessionsEnabled === true ? { sessionInstances: { "codex:local": true, "claude:wsl:test": true } } : {},
          },
        };
      }
      if (pathname === "/api/settings/environments") {
        return {
          status: 200,
          body: {
            types: [
              { id: "codex", label: "Codex" },
              ...(state.claudeSessionsEnabled === true ? [{ id: "claude", label: "Claude" }] : []),
              ...(state.antigravitySessionsEnabled === true ? [{ id: "antigravity", label: "Antigravity" }] : []),
            ],
            instances: [
              { id: "codex:local", backend: "codex", label: "Codex", ready: true, legacyDefault: true },
              ...(Array.isArray(state.extraInstances) ? state.extraInstances : []),
            ],
          },
        };
      }
      if (pathname === "/api/read/sidebar") {
        const parent = state.threads.get("thread-parent-1");
        const slow = state.threads.get("thread-slow-1");
        return {
          status: 200,
          body: {
            preferences: { mode: "list", sort: "updated_at" },
            projects: [{ id: "proj-demo", name: "demo", path: "/workspace/demo", threads: [] }],
            pinnedThreads: [],
            recent: [
              {
                id: parent.id,
                title: parent.title,
                backend: "codex",
                instanceId: "codex:local",
                cwd: parent.cwd,
                updatedAt: 2000,
                status: { type: "idle" },
              },
              {
                id: slow.id,
                title: slow.title,
                backend: "codex",
                instanceId: "codex:local",
                cwd: slow.cwd,
                updatedAt: 1000,
                status: { type: "idle" },
              },
              ...(Array.isArray(state.extraRecentThreads) ? state.extraRecentThreads : []),
            ],
            hasMoreRecent: false,
            unreadSideThreads: [],
          },
        };
      }
      if (pathname === "/api/read/relatedThreads") {
        const side = state.threads.get("side-shared-1");
        return {
          status: 200,
          body: {
            ok: true,
            threadId: body.threadId,
            subagents: [],
            completedSubagents: [],
            completedSubagentCount: 0,
            subagentsComplete: true,
            sideThreadsComplete: true,
            canCreateSideThread: true,
            sideThreads:
              body.threadId === "thread-parent-1"
                ? [
                    {
                      id: side.id,
                      title: side.title,
                      parentThreadId: "thread-parent-1",
                      ephemeral: false,
                      status: side.status,
                      hasUnreadTurn: false,
                    },
                  ]
                : [],
          },
        };
      }
      if (pathname === "/api/read/thread") {
        const isSlow = body.threadId === "thread-slow-1" && state.slowDelayMs > 0;
        if (isSlow) {
          state.slowStarted += 1;
          await new Promise(resolve => setTimeout(resolve, state.slowDelayMs));
        }
        const entry = state.threads.get(body.threadId);
        if (!entry) return { status: 404, body: { message: `unknown thread: ${body.threadId}` }, isSlow };
        return { status: 200, body: { thread: buildThreadView(entry) }, isSlow };
      }
      if (pathname === "/api/read/history") {
        const isSlow = body.threadId === "thread-slow-1" && state.slowDelayMs > 0;
        if (isSlow) {
          state.slowStarted += 1;
          await new Promise(resolve => setTimeout(resolve, state.slowDelayMs));
        }
        const entry = state.threads.get(body.threadId);
        if (!entry) return { status: 404, body: { message: `unknown thread: ${body.threadId}` }, isSlow };
        return {
          status: 200,
          body: {
            data: [...entry.turns].reverse(),
            turnIds: entry.turns.map(t => t.id),
            nextCursor: null,
            ...(entry.sideHistoryVersion === 1 ? { sideHistoryVersion: 1 } : {}),
            ephemeral: entry.ephemeral === true,
          },
          isSlow,
        };
      }
      if (pathname === "/api/settings/prompt-optimization") {
        return {
          status: 200,
          body: {
            ok: true,
            defaults: {
              instanceId: "codex:local",
              model: "",
              reasoningEffort: "medium",
              style: "concise",
              includeRecentContext: false,
              prompts: { concise: "简洁模板", structured: "结构化模板", coding: "编程模板" },
            },
          },
        };
      }
      if (pathname === "/api/read/models") {
        if (typeof state.onReadModels === "function") return state.onReadModels(body);
        return {
          status: 200,
          body: {
            models: [{ id: "gpt-5.4", name: "GPT-5.4", supportedReasoningEfforts: ["medium", "high"] }],
            defaults: { model: "gpt-5.4", reasoningEffort: "medium" },
          },
        };
      }
      if (pathname === "/api/read/scheduledTasks") {
        if (typeof state.onReadScheduledTasks === "function") return state.onReadScheduledTasks(body);
        return { status: 200, body: { ok: true, tasks: [] } };
      }
      if (pathname === "/api/read/scheduledTaskPreview") {
        if (typeof state.onReadScheduledTaskPreview === "function") return state.onReadScheduledTaskPreview(body);
        return { status: 200, body: { ok: true, valid: true, timezone: "Asia/Shanghai", nextRunsMs: [Date.now() + 3600_000] } };
      }
      if (pathname === "/api/read/skills") {
        if (typeof state.onReadSkills === "function") return state.onReadSkills(body);
        return { status: 200, body: { skills: [] } };
      }
      if (pathname === "/api/workspace/preview" || pathname === "/api/workspace/file") {
        if (typeof state.onWorkspaceFile === "function") return state.onWorkspaceFile(body, pathname);
        return {
          status: 200,
          body: {
            ok: true,
            kind: "text",
            root: "/workspace",
            path: body.path || "",
            content: `# Mock File\n${body.path || ""}`,
            revision: "rev-1",
            totalLines: 2,
            lines: ["# Mock File", String(body.path || "")],
          },
        };
      }
      if (pathname === "/api/read/scheduledMessages") return { status: 200, body: { messages: [], revision: 0 } };
      if (pathname === "/api/read/backgroundTasks") return { status: 200, body: { items: [], supported: true } };
      if (pathname === "/api/action/send") {
        const requestId = headers["idempotency-key"] || `send-req-${Date.now()}`;
        if (typeof state.onSendAction === "function") {
          return await state.onSendAction(body, requestId);
        }
        const turnId = `turn-sent-${Date.now()}`;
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
      if (pathname.startsWith("/api/action/")) {
        const requestId = headers["idempotency-key"] || `act-req-${Date.now()}`;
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
        if (reply.isSlow) state.slowDelivered += 1;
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
          if (reply.isSlow) state.slowDelivered += 1;
        }
      });
      socket.on("data", decode);
      socket.on("close", () => wsClients.delete(socket));
      socket.on("error", () => wsClients.delete(socket));
      try {
        socket.write(encodeWsTextFrame(JSON.stringify({ method: "remote/connected", params: { serverId: "real-app-srv-1" } })));
      } catch {}
    });

    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    return {
      server,
      origin: `http://127.0.0.1:${port}`,
      state,
      apiLog,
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

  test("真实 index.html 端到端验收（阶段 B1）：PC 与手机双宽度验证主面板重绑、防旧读串页与主侧共看同侧边线程实时同步", async t => {
    if (!sharedBrowser) {
      t.skip("当前环境未检测到 Chrome/Edge 可执行文件");
      return;
    }

    const mock = await startRealAppMockServer();
    const browser = await openIsolatedBrowserPage();
    const { cdp } = browser;

    async function waitFor(expr, timeoutMs = 6000) {
      return waitForCondition(cdp, expr, {
        timeoutMs,
        onTimeout: async () => {
          const diag = await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const st = await import("/core/state.js");
          const mp = reg.getMainConversationPane();
          return {
            hash: location.hash,
            connected: st.getConnected(),
            pageLeaving: st.getPageLeaving(),
            docHidden: document.hidden,
            selectedId: st.selectedId,
            creating: st.creating,
            selectionVersion: st.selectionVersion,
            mainDiag: mp?.getDiagnostics?.() || null,
            mainInFlight: mp?.hasInFlightRead?.() ?? null,
            rows: [...document.querySelectorAll("#sidebar-content .thread-row")].map(n => n.dataset.threadId),
            title: document.getElementById("thread-title")?.textContent,
            messagesText: (document.getElementById("messages")?.textContent || "").slice(0, 160),
            noticeText: [...document.querySelectorAll("#notice, .notice, [role='alert']")].map(n => n.textContent.trim()).filter(Boolean),
            sidebarOpen: document.querySelector(".workspace")?.classList.contains("sidebar-open") === true,
            menuLayerHidden: document.querySelector(".session-related-menu-layer")?.hidden ?? null,
            triggerExpanded: document.getElementById("open-session-tools")?.getAttribute("aria-expanded") ?? null,
            dockHidden: document.querySelector(".workspace-reader")?.hidden ?? null,
            dockTabs: [...document.querySelectorAll(".workspace-reader-tab")].map(n => n.textContent.trim()),
            menuBtns: [...document.querySelectorAll(".session-related-menu button")].map(b => ({ key: b.dataset.menuKey || "", text: b.textContent.trim(), disabled: b.disabled })),
            sidePanes: [...document.querySelectorAll(".workspace-reader [data-pane-mode]")].map(n => ({ ...n.dataset, text: (n.textContent || "").slice(0, 80) }))
          };
        })()`);
          const label = typeof expr === "function" ? expr.toString() : String(expr);
          return `等待真实页面条件超时：${label}\ndiag=${JSON.stringify(diag)}\napiLog=${JSON.stringify(mock.apiLog.slice(-15))}\nexceptions=${JSON.stringify(cdp.exceptions)}`;
        },
      });
    }

    try {
      await t.test("PC 宽度（1280×860）：真实 index.html 主面板挂载、快速切会话作废旧读、主会话切到已有侧边标签线程并保持单源实时同步", async () => {
        cdp.exceptions.length = 0;
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
        await cdp.navigateAndWaitLoad(`${mock.origin}/index.html`);

        // 1) 等待真实 shell.js 挂载主会话面板实例与侧栏列表
        const mounted = await waitFor(`(() => {
        const main = document.querySelector("main.conversation");
        const items = document.querySelectorAll("#sidebar-content .thread-row");
        if (!main || main.dataset.paneMode !== "main" || !main.dataset.paneId || items.length < 2) return null;
        return {
          paneId: main.dataset.paneId,
          paneMode: main.dataset.paneMode,
          epoch: Number(main.dataset.bindingEpoch || "0"),
          sidebarCount: items.length
        };
      })()`);
        assert.equal(mounted.paneMode, "main", "真实 index.html 必须挂载 mode=main 的主会话面板");
        assert.ok(mounted.paneId.startsWith("main-"), "主面板必须持有独立 paneId");

        // 2) 点击侧栏选中父主会话 A，验证正文与标题加载
        await cdp.clickSelector('#sidebar-content .thread-row[data-thread-id="thread-parent-1"] .thread-link');
        const parentState = await waitFor(`(() => {
        const main = document.querySelector("main.conversation");
        const text = document.getElementById("messages")?.textContent || "";
        if (main?.dataset.threadId !== "thread-parent-1" || !text.includes("父主会话正文 A")) return null;
        return {
          epoch: Number(main.dataset.bindingEpoch || "0"),
          title: document.getElementById("thread-title")?.textContent?.trim() || "",
          text
        };
      })()`);
        assert.ok(parentState.epoch > mounted.epoch, "切换会话必须递增主面板 bindingEpoch");
        assert.equal(parentState.title, "父主会话 A");

        // 3) 快速连切：先点慢会话 S（延迟 360ms），未返回前立刻切回父主会话 A，等待全部慢回包送达后确认旧慢读取被 bindingEpoch 作废、零串页
        mock.state.slowStarted = 0;
        mock.state.slowDelivered = 0;
        await cdp.clickSelector('#sidebar-content .thread-row[data-thread-id="thread-slow-1"] .thread-link');
        await waitFor(() => mock.state.slowStarted >= 1);
        await cdp.clickSelector('#sidebar-content .thread-row[data-thread-id="thread-parent-1"] .thread-link');
        await waitFor(() => mock.state.slowDelivered >= mock.state.slowStarted && mock.state.slowDelivered >= 1);
        await waitFor(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const mp = reg.getMainConversationPane();
        return document.querySelector("main.conversation")?.dataset.threadId === "thread-parent-1" && mp && !mp.hasInFlightRead();
      })()`);
        await waitTwoFrames(cdp);
        const afterFastSwitch = await cdp.eval(`(() => ({
        threadId: document.querySelector("main.conversation")?.dataset.threadId || "",
        epoch: Number(document.querySelector("main.conversation")?.dataset.bindingEpoch || "0"),
        title: document.getElementById("thread-title")?.textContent?.trim() || "",
        text: document.getElementById("messages")?.textContent || ""
      }))()`);
        assert.equal(afterFastSwitch.threadId, "thread-parent-1");
        assert.ok(afterFastSwitch.epoch >= parentState.epoch + 2, "两次切换必须连续递增 bindingEpoch");
        assert.equal(afterFastSwitch.title, "父主会话 A");
        assert.ok(!afterFastSwitch.text.includes("慢会话旧回包内容"), "慢会话迟到回包必须被旧代次丢弃，不得污染父主会话");

        // 4) 核心 B1 必测场景：打开侧边线程 side-shared-1 到右侧标签页，再把主会话切到同一侧边线程 side-shared-1
        await cdp.clickSelector("#open-session-tools");
        await waitFor(`!!document.querySelector('.session-related-menu button[data-menu-key="side:side-shared-1"]')`);
        await cdp.clickSelector('.session-related-menu button[data-menu-key="side:side-shared-1"]');
        const sideOpened = await waitFor(`(() => {
        const sidePane = document.querySelector('.workspace-reader [data-pane-mode="side"][data-thread-id="side-shared-1"]');
        const text = sidePane?.textContent || "";
        if (!sidePane || !text.includes("侧边初始回复")) return null;
        return { paneId: sidePane.dataset.paneId, text };
      })()`);
        assert.ok(sideOpened.paneId.startsWith("side-"), "右侧标签必须挂载同文档 side 面板并展示侧边初始回复");

        // 主会话通过真实 hash 路由切到同一侧边线程 side-shared-1（此时父会话上下文中的 side-shared-1 侧边标签仍存在）
        const epochBeforeSideMain = afterFastSwitch.epoch;
        await cdp.eval(`window.location.hash = "thread=side-shared-1";`);
        const mainOnSide = await waitFor(`(() => {
        const main = document.querySelector("main.conversation");
        const text = document.getElementById("messages")?.textContent || "";
        if (main?.dataset.threadId !== "side-shared-1" || !text.includes("侧边初始回复")) return null;
        return { epoch: Number(main.dataset.bindingEpoch || "0"), text };
      })()`);
        assert.ok(mainOnSide.epoch > epochBeforeSideMain, "主会话切入侧边线程必须递增主面板 bindingEpoch");

        // 服务端经真实 WebSocket 推送实时轮次与回复到 side-shared-1（此时 side-shared-1 正是主会话选中线程）
        mock.state.threads.get("side-shared-1").turns.push({
          id: "side-turn-2",
          status: "completed",
          items: [{ id: "side-a2", type: "agentMessage", status: "completed", text: "主侧共看实时新增回复" }],
        });
        mock.pushEvent({
          method: "turn/started",
          params: { threadId: "side-shared-1", turn: { id: "side-turn-2", status: "inProgress", items: [] } },
        });
        mock.pushEvent({
          method: "item/started",
          params: {
            threadId: "side-shared-1",
            turnId: "side-turn-2",
            item: { id: "side-a2", type: "agentMessage", status: "inProgress", text: "" },
          },
        });
        mock.pushEvent({
          method: "item/agentMessage/delta",
          params: { threadId: "side-shared-1", turnId: "side-turn-2", itemId: "side-a2", delta: "主侧共看实时新增回复" },
        });
        mock.pushEvent({
          method: "item/completed",
          params: {
            threadId: "side-shared-1",
            turnId: "side-turn-2",
            item: { id: "side-a2", type: "agentMessage", status: "completed", text: "主侧共看实时新增回复" },
          },
        });
        mock.pushEvent({
          method: "turn/completed",
          params: { threadId: "side-shared-1", turn: { id: "side-turn-2", status: "completed" } },
        });
        // [B2] 同步推送 remote/sidebarChanged 标题更新，验证对同线程主/侧面板只做单次订阅分发且零异常诊断
        mock.state.threads.get("side-shared-1").title = "共享侧边线程 X（已同步）";
        mock.pushEvent({ method: "remote/sidebarChanged", params: { threadId: "side-shared-1", title: "共享侧边线程 X（已同步）" } });

        await waitFor(`(document.getElementById("messages")?.textContent || "").includes("主侧共看实时新增回复")`);

        // 点击返回按钮切回父主会话 A：右侧原本保留的 side-shared-1 侧边标签恢复可见，并立即从同一单源 liveStore 展示实时新增回复
        await waitFor(
          `document.getElementById("related-session-back")?.hidden === false && getComputedStyle(document.querySelector("main.conversation")).transform === "none"`,
        );
        await cdp.clickSelector("#related-session-back");
        const backToParent = await waitFor(`(() => {
        const main = document.querySelector("main.conversation");
        const mainText = document.getElementById("messages")?.textContent || "";
        const sidePane = document.querySelector('.workspace-reader [data-pane-mode="side"][data-thread-id="side-shared-1"]');
        const sideText = sidePane?.textContent || "";
        const sideTabText = [...document.querySelectorAll(".workspace-reader-tab")].map(n => n.textContent.trim()).join("|");
        if (main?.dataset.threadId !== "thread-parent-1" || !mainText.includes("父主会话正文 A")) return null;
        if (!sidePane || !sideText.includes("主侧共看实时新增回复")) return null;
        return { mainText, sideText, sideTabText, sidePaneId: sidePane.dataset.paneId, mainEpoch: Number(main.dataset.bindingEpoch || "0") };
      })()`);
        assert.equal(backToParent.sidePaneId, sideOpened.paneId, "返回父主会话后必须复用原侧边标签面板实例（不重建、不丢失状态）");
        assert.ok(!backToParent.mainText.includes("主侧共看实时新增回复"), "切回父主会话后主正文不得串入侧边消息");
        assert.ok(backToParent.sideText.includes("主侧共看实时新增回复"), "切回父主会话后恢复的侧边标签必须无交接窗口地呈现实时新增回复");
        assert.ok(backToParent.sideTabText.includes("共享侧边线程 X（已同步）"), "[B2] remote/sidebarChanged 必须经统一订阅分发同步更新同线程侧边标签标题");
        const b2Diag = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        return reg.getMainConversationPane()?.getDiagnostics?.() || null;
      })()`);
        assert.equal(b2Diag?.dispatchErrors?.length, 0, "[B2] 事件分发过程不得产生处理器异常诊断记录");
        assert.equal(b2Diag?.subscriberErrors?.length, 0, "[B2] SessionModel 订阅更新不得产生异常诊断记录");

        // 等待 related-session-back 退场过渡动画完成（workspace.inert 恢复 false）并关闭常驻会话菜单
        await waitFor(`!document.querySelector(".workspace")?.inert`);
        await cdp.eval(`import("/features/shell-state.js").then(m => m.sessionMenu?.close?.(false, true))`);
        await waitFor(`document.querySelector(".session-related-menu-layer")?.hidden !== false`);

        // [B3] 真实 index.html 主会话输入区由 session-composer 渲染，验证 AGENTS.md 发送与显示约束 + 主侧输入区无 ID 冲突隔离
        const b3DomCheck = await cdp.eval(`(() => {
        const prompts = [...document.querySelectorAll(".prompt-editor")];
        const mainPrompt = document.getElementById("prompt");
        const sidePrompt = document.querySelector('.workspace-reader [data-pane-mode="side"] .prompt-editor');
        return {
          promptCount: prompts.length,
          mainHasId: mainPrompt?.id === "prompt",
          sideHasNoId: !!sidePrompt && sidePrompt.id === "",
          uniquePromptIds: document.querySelectorAll("#prompt").length
        };
      })()`);
        assert.ok(b3DomCheck.promptCount >= 2, "[B3] PC 同屏必须同时存在主会话与侧边会话两个 session-composer 实例");
        assert.equal(b3DomCheck.uniquePromptIds, 1, "[B3] 整页只能有唯一主宿主 #prompt，侧边严禁冲突");
        assert.equal(b3DomCheck.sideHasNoId, true, "[B3] 侧边输入区不得分配全局 #prompt ID");

        // 拦截主会话发送：在途期间不提前插正文，成功直发后展示 1 次，原生 userMessage 到达后去重接替仍仅展示 1 次
        let releaseSend = null;
        let capturedSend = null;
        mock.state.onSendAction = async (body, requestId) => {
          capturedSend = { body, requestId };
          await new Promise(resolve => {
            releaseSend = resolve;
          });
          const turnId = "turn-b3-pc-1";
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
              },
            },
          };
        };
        try {
          await cdp.eval(`(() => {
        const p = document.getElementById("prompt");
        p.focus();
        p.value = "B3真实发送验收消息";
        p.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
          await waitFor(`document.getElementById("send")?.disabled === false`);
          await cdp.clickSelector("#send");
          await waitFor(`!!document.getElementById("send-status")?.textContent?.includes("发送中")`);
          await waitFor(() => Boolean(capturedSend));
          const textWhileSending = await cdp.eval(`document.getElementById("messages")?.textContent || ""`);
          assert.ok(!textWhileSending.includes("B3真实发送验收消息"), "[B3/AGENTS.md] 发送中未收到成功回执前不得提前将消息插入会话正文");
          assert.ok(capturedSend && capturedSend.body.prompt === "B3真实发送验收消息");
          releaseSend();
          releaseSend = null;
          await waitFor(`(document.getElementById("messages")?.textContent || "").includes("B3真实发送验收消息")`);
          // 推送同一 clientUserMessageId 的原生 userMessage，核对去重接替后正文仅出现 1 次
          mock.state.threads.get("thread-parent-1").turns.push({
            id: "turn-b3-pc-1",
            status: "completed",
            items: [
              {
                id: "native-u-b3-pc-1",
                type: "userMessage",
                clientUserMessageId: capturedSend.body.clientUserMessageId,
                content: [{ type: "text", text: "B3真实发送验收消息" }],
              },
            ],
          });
          mock.pushEvent({
            method: "turn/started",
            params: { threadId: "thread-parent-1", turn: { id: "turn-b3-pc-1", status: "inProgress", items: [] } },
          });
          mock.pushEvent({
            method: "item/completed",
            params: {
              threadId: "thread-parent-1",
              turnId: "turn-b3-pc-1",
              item: {
                id: "native-u-b3-pc-1",
                type: "userMessage",
                clientUserMessageId: capturedSend.body.clientUserMessageId,
                content: [{ type: "text", text: "B3真实发送验收消息" }],
              },
            },
          });
          mock.pushEvent({
            method: "turn/completed",
            params: { threadId: "thread-parent-1", turn: { id: "turn-b3-pc-1", status: "completed" } },
          });
          await waitFor(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const turn = reg.getMainConversationPane()?.state?.turns?.get("turn-b3-pc-1");
        return Boolean(turn && turn.status === "completed" && turn.items?.some(item => item.id === "native-u-b3-pc-1"));
      })()`);
          await waitTwoFrames(cdp);
          const occurrencesAfterNative = await cdp.eval(`((document.getElementById("messages")?.textContent || "").match(/B3真实发送验收消息/g) || []).length`);
          assert.equal(occurrencesAfterNative, 1, "[B3/AGENTS.md] 原生消息到达后必须按稳定身份去重接替，正文仅显示 1 次");
        } finally {
          releaseSend?.();
          mock.state.onSendAction = null;
        }

        // [B4/M2] 真实 index.html 验证主会话模型菜单与侧边共享统一 pane-model:<paneId> 登记进 overlay-coordinator，外部点击与 Esc 单一路径精准收起
        await cdp.clickSelector("#model-button");
        const pcModelOpened = await waitFor(`(async () => {
        const oc = await import("/core/overlay-coordinator.js");
        const reg = await import("/core/pane-registry.js");
        const mainPane = reg.getMainConversationPane();
        const snap = oc.getOpenOverlaySnapshot();
        const menu = document.getElementById("model-settings");
        if (!menu || menu.hidden || !mainPane) return null;
        return {
          ids: snap.map(item => item.id),
          hasMainModel: snap.some(item => item.id === \`pane-model:\${mainPane.id}\` && item.kind === "model-menu")
        };
      })()`);
        assert.equal(pcModelOpened.hasMainModel, true, "[B4] 主会话模型菜单打开后必须在 overlay-coordinator 快照中可见");
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await waitFor(`document.getElementById("model-settings")?.hidden === true`);
        // 再次打开并用外部空白点击收起
        await cdp.clickSelector("#model-button");
        await waitFor(`document.getElementById("model-settings")?.hidden === false`);
        await cdp.clickSelector("#messages");
        await waitFor(`document.getElementById("model-settings")?.hidden === true`);

        // [B5] 真实 index.html 验证：右侧侧边面板在无 handleEscape 外壳下经单一 overlay-coordinator 消费 Esc 收起模型菜单，且主/侧共享租约可观测
        await cdp.clickSelector(".workspace-reader .conversation-pane--side .model-button");
        const sideModelOpened = await waitFor(`(async () => {
        const oc = await import("/core/overlay-coordinator.js");
        const reg = await import("/core/pane-registry.js");
        const snap = oc.getOpenOverlaySnapshot();
        const sidePane = reg.getSideConversationPanes().find(p => p.mode === "side");
        const mainPane = reg.getMainConversationPane();
        const menu = document.querySelector(".workspace-reader .conversation-pane--side .model-settings");
        if (!menu || menu.hidden || !sidePane || !mainPane) return null;
        return {
          hasSideModel: snap.some(item => item.id.startsWith("pane-model:")),
          mainHasHandleEscape: typeof mainPane.handleEscape !== "undefined",
          sideHasHandleEscape: typeof sidePane.handleEscape !== "undefined",
          mainLeaseCount: mainPane.getDiagnostics().leases.length,
          sideLeaseCount: sidePane.getDiagnostics().leases.length
        };
      })()`);
        assert.equal(sideModelOpened.hasSideModel, true, "[B5] 侧边模型菜单必须登记在 overlay-coordinator");
        assert.equal(sideModelOpened.mainHasHandleEscape, false, "[B5] 主面板不得再保留已废弃的 handleEscape 外壳");
        assert.equal(sideModelOpened.sideHasHandleEscape, false, "[B5] 侧边面板不得再保留已废弃的 handleEscape 外壳");
        assert.ok(sideModelOpened.mainLeaseCount >= 1 && sideModelOpened.sideLeaseCount >= 1, "[B5] 主/侧面板必须均持有活跃会话租约");
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await waitFor(`document.querySelector(".workspace-reader .conversation-pane--side .model-settings")?.hidden === true`);
        const dockStillOpenAfterSideEsc = await cdp.eval(`document.querySelector(".workspace-reader")?.hidden === false`);
        assert.equal(dockStillOpenAfterSideEsc, true, "[B5] Esc 仅收起侧边模型菜单，不得关闭或隐藏右侧会话标签栏");

        // [UI-001] 真实 index.html 验证：末轮失败后侧栏保留红色三角异常图标，标题区不渲染状态图标
        mock.pushEvent({
          method: "turn/completed",
          params: {
            threadId: "thread-parent-1",
            turn: { id: "turn-ui001-fail", status: "failed", error: { message: "boom" } },
          },
        });
        const ui001Check = await waitFor(`(() => {
        const rowIcon = document.querySelector('#sidebar-content .thread-row[data-thread-id="thread-parent-1"] .thread-state.error');
        if (!rowIcon || !rowIcon.querySelector("svg")) return null;
        return {
          sidebarErrorLabel: rowIcon.getAttribute("aria-label") || rowIcon.title || "",
          headerThreadState: !!document.getElementById("thread-state"),
          headerStateIcon: !!document.querySelector(".conversation-header .thread-state-header")
        };
      })()`);
        assert.equal(ui001Check.sidebarErrorLabel, "执行失败", "[UI-001] 侧栏必须继续展示红色异常三角与提示");
        assert.equal(ui001Check.headerThreadState, false, "[UI-001] 标题区不得存在 #thread-state 节点");
        assert.equal(ui001Check.headerStateIcon, false, "[UI-001] 标题区不得渲染 .thread-state-header 状态图标");

        assert.equal(cdp.exceptions.length, 0, `PC 真实 index.html 验收不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
      });

      await t.test("手机宽度（390×844）：真实 index.html 整页导航切入侧边线程、实时流更新与返回父会话", async () => {
        cdp.exceptions.length = 0;
        await cdp.eval(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} })()`);
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
        await cdp.navigateAndWaitLoad(`${mock.origin}/index.html`);

        await waitFor(`(() => {
        const main = document.querySelector("main.conversation");
        return main && main.dataset.paneMode === "main" && document.querySelectorAll("#sidebar-content .thread-row").length >= 2;
      })()`);

        // 打开手机抽屉侧栏，等待滑入动画到位后选择父主会话 A
        await cdp.clickSelector("#open-sidebar");
        await waitFor(`(() => {
        const ws = document.querySelector(".workspace");
        const sidebar = document.querySelector(".sidebar");
        const link = document.querySelector('#sidebar-content .thread-row[data-thread-id="thread-parent-1"] .thread-link');
        if (!ws?.classList.contains("sidebar-open") || !sidebar || !link) return false;
        const running = sidebar.getAnimations?.().some(a => a.playState === "running") ?? false;
        if (running) return false;
        const sRect = sidebar.getBoundingClientRect();
        const rect = link.getBoundingClientRect();
        return Math.abs(sRect.left) <= 1 && rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= window.innerWidth;
      })()`);
        await cdp.clickSelector('#sidebar-content .thread-row[data-thread-id="thread-parent-1"] .thread-link');
        const mobileParent = await waitFor(`(() => {
        const main = document.querySelector("main.conversation");
        const text = document.getElementById("messages")?.textContent || "";
        const drawerOpen = document.querySelector(".workspace")?.classList.contains("sidebar-open") === true;
        if (drawerOpen || main?.dataset.threadId !== "thread-parent-1" || !text.includes("父主会话正文 A")) return null;
        return {
          epoch: Number(main.dataset.bindingEpoch || "0"),
          backHidden: document.getElementById("related-session-back")?.hidden === true,
          dockHidden: !document.querySelector(".workspace-reader:not([hidden])")
        };
      })()`);
        assert.equal(mobileParent.backHidden, true);
        assert.equal(mobileParent.dockHidden, true, "手机宽度下不得启用 PC 右侧分栏");

        // 等待移动端抽屉收起动画完成且按钮不再被遮罩拦截后点击会话菜单
        await waitFor(`(() => {
        const ws = document.querySelector(".workspace");
        const sidebar = document.querySelector(".sidebar");
        const backdrop = document.querySelector(".sidebar-backdrop");
        const btn = document.getElementById("open-session-tools");
        if (!btn || ws?.classList.contains("sidebar-open")) return false;
        if (sidebar?.getAnimations?.().some(a => a.playState === "running")) return false;
        if (backdrop?.getAnimations?.().some(a => a.playState === "running")) return false;
        const rect = btn.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return Boolean(hit && (hit === btn || btn.contains(hit)));
      })()`);
        await cdp.clickSelector("#open-session-tools");
        await waitFor(`!!document.querySelector('.session-related-menu button[data-menu-key="side:side-shared-1"]')`);
        await cdp.clickSelector('.session-related-menu button[data-menu-key="side:side-shared-1"]');
        const mobileSide = await waitFor(`(() => {
        const main = document.querySelector("main.conversation");
        const text = document.getElementById("messages")?.textContent || "";
        const backBtn = document.getElementById("related-session-back");
        if (main?.dataset.threadId !== "side-shared-1" || !text.includes("侧边初始回复") || backBtn?.hidden !== false) return null;
        return { epoch: Number(main.dataset.bindingEpoch || "0"), text };
      })()`);
        assert.ok(mobileSide.epoch > mobileParent.epoch, "手机端整页进入侧边会话必须递增主面板 bindingEpoch");

        // WebSocket 实时推送到当前手机整页侧边会话
        mock.pushEvent({
          method: "turn/started",
          params: { threadId: "side-shared-1", turn: { id: "side-turn-mobile", status: "inProgress", items: [] } },
        });
        mock.pushEvent({
          method: "item/started",
          params: {
            threadId: "side-shared-1",
            turnId: "side-turn-mobile",
            item: { id: "side-am1", type: "agentMessage", status: "inProgress", text: "" },
          },
        });
        mock.pushEvent({
          method: "item/agentMessage/delta",
          params: { threadId: "side-shared-1", turnId: "side-turn-mobile", itemId: "side-am1", delta: "手机端实时更新" },
        });
        mock.pushEvent({
          method: "item/completed",
          params: {
            threadId: "side-shared-1",
            turnId: "side-turn-mobile",
            item: { id: "side-am1", type: "agentMessage", status: "completed", text: "手机端实时更新" },
          },
        });
        mock.pushEvent({
          method: "turn/completed",
          params: { threadId: "side-shared-1", turn: { id: "side-turn-mobile", status: "completed" } },
        });
        await waitFor(`(document.getElementById("messages")?.textContent || "").includes("手机端实时更新")`);

        // 点击返回按钮回到父主会话 A（须等 related-session-enter 170ms 入场位移动画结束，避免点在视口外偏移坐标）
        await waitFor(
          `document.getElementById("related-session-back")?.hidden === false && getComputedStyle(document.querySelector("main.conversation")).transform === "none"`,
        );
        await cdp.clickSelector("#related-session-back");
        const mobileBack = await waitFor(`(() => {
        const main = document.querySelector("main.conversation");
        const text = document.getElementById("messages")?.textContent || "";
        const backBtn = document.getElementById("related-session-back");
        if (main?.dataset.threadId !== "thread-parent-1" || !text.includes("父主会话正文 A") || backBtn?.hidden !== true) return null;
        return { epoch: Number(main.dataset.bindingEpoch || "0"), text };
      })()`);
        assert.ok(mobileBack.epoch > mobileSide.epoch, "手机端返回父主会话必须递增 bindingEpoch");
        assert.ok(!mobileBack.text.includes("手机端实时更新"), "返回父主会话后正文不得残留侧边实时消息");
        // 等待手机端 related-session-back 退场动画完成（workspace.inert 恢复 false）并关闭展开的会话菜单
        await waitFor(`!document.querySelector(".workspace")?.inert`);
        await cdp.eval(`import("/features/shell-state.js").then(m => m.sessionMenu?.close?.(false, true))`);
        await waitFor(`document.querySelector(".session-related-menu-layer")?.hidden !== false`);
        // [B3] 手机宽度下验证由 session-composer 渲染的主会话输入区可正常输入并发送消息
        await cdp.eval(`(() => {
        const p = document.getElementById("prompt");
        p.focus();
        p.value = "B3手机端发送消息";
        p.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
        await waitFor(`document.getElementById("send")?.disabled === false`);
        await cdp.clickSelector("#send");
        await waitFor(`(document.getElementById("messages")?.textContent || "").includes("B3手机端发送消息")`);
        // [B4] 手机宽度下验证主会话模型菜单经 overlay-coordinator 统一 Esc 收起
        await cdp.clickSelector("#model-button");
        await waitFor(`document.getElementById("model-settings")?.hidden === false`);
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await waitFor(`document.getElementById("model-settings")?.hidden === true`);
        assert.equal(cdp.exceptions.length, 0, `手机宽度真实 index.html 验收不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
      });

      await t.test("真实浏览器验收（网络探测）：手机端 Wi-Fi 切换与短暂波动保持输入焦点和模型菜单不中断，硬离线仍可编辑本地草稿", async () => {
        cdp.exceptions.length = 0;
        await cdp.eval(`(() => {
        const p = document.getElementById("prompt");
        p.focus();
        p.value = "手机切网测试草稿";
        p.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
        await waitFor(`document.activeElement?.id === "prompt" && document.getElementById("send")?.disabled === false`);

        // 1) 模拟 Wi-Fi 切换瞬时 offline：进入宽限态，顶栏柔和显示“重连中…”，输入框不失焦、不禁用，发送按钮不闪烁锁死
        await cdp.eval(`window.dispatchEvent(new Event("offline"))`);
        const duringFluctuation = await waitFor(`(() => {
        const indicator = document.getElementById("connection-state");
        const prompt = document.getElementById("prompt");
        const send = document.getElementById("send");
        if (!indicator || indicator.textContent.trim() !== "重连中…") return null;
        return {
          text: indicator.textContent.trim(),
          isPending: indicator.classList.contains("pending"),
          isOnline: indicator.classList.contains("online"),
          promptFocused: document.activeElement === prompt,
          promptDisabled: prompt.disabled === true,
          sendDisabled: send.disabled === true,
          draftValue: prompt.value
        };
      })()`);
        assert.equal(duringFluctuation.text, "重连中…");
        assert.equal(duringFluctuation.isPending, true);
        assert.equal(duringFluctuation.isOnline, false);
        assert.equal(duringFluctuation.promptFocused, true, "短暂网络波动期间绝不能把输入框 blur 踢焦收起手机键盘");
        assert.equal(duringFluctuation.promptDisabled, false, "短暂波动期间编辑框必须保持可编辑");
        assert.equal(duringFluctuation.sendDisabled, false, "短暂波动宽限期内控件不得瞬间置灰跳闪");
        assert.equal(duringFluctuation.draftValue, "手机切网测试草稿");

        // 2) 打开模型菜单期间收到切网与 online 恢复事件：浮层保持打开不被强关，顶栏平滑恢复在线
        await cdp.clickSelector("#model-button");
        await waitFor(`document.getElementById("model-settings")?.hidden === false`);
        await cdp.eval(`(() => {
        window.dispatchEvent(new CustomEvent("elves-network-changed", {
          detail: { transport: "cellular", connected: true, changed: true, reason: "route-change" }
        }));
        window.dispatchEvent(new Event("online"));
      })()`);
        const afterRecovery = await waitFor(`(() => {
        const indicator = document.getElementById("connection-state");
        const menu = document.getElementById("model-settings");
        if (!indicator || !indicator.classList.contains("online")) return null;
        return {
          text: indicator.textContent.trim(),
          menuStillOpen: menu?.hidden === false
        };
      })()`);
        assert.equal(afterRecovery.menuStillOpen, true, "Wi-Fi 切换恢复期间不得强行关闭用户已打开的模型菜单");
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await waitFor(`document.getElementById("model-settings")?.hidden === true`);

        // 3) 模拟持续离线超宽限后进入硬离线：编辑框仍保持可编辑草稿不踢焦、文案准确、联机浮层干净收起，仅发送按钮禁用
        await cdp.clickSelector("#model-button");
        await waitFor(`document.getElementById("model-settings")?.hidden === false`);
        const hardOffline = await cdp.eval(`(async () => {
        const conn = await import("/features/session/connection.js");
        const prompt = document.getElementById("prompt");
        prompt.focus();
        conn.setConnection(false);
        const send = document.getElementById("send");
        const indicator = document.getElementById("connection-state");
        const modelMenu = document.getElementById("model-settings");
        const pasteRes = await prompt.handleContextMenuPaste?.({ snapshot: null });
        return {
          promptFocused: document.activeElement === prompt,
          promptDisabled: prompt.disabled === true,
          placeholder: prompt.placeholder || prompt.dataset.placeholder || "",
          sendDisabled: send.disabled === true,
          sendTitle: send.title || "",
          indicatorText: indicator?.textContent?.trim() || "",
          modelMenuHidden: modelMenu?.hidden === true,
          offlinePasteDelegatedToTextMenu: pasteRes?.handled === false
        };
      })()`);
        assert.equal(hardOffline.promptFocused, true, "硬离线时仍不得踢掉输入焦点收起键盘");
        assert.equal(hardOffline.promptDisabled, false, "硬离线时仍应允许继续编辑本地草稿");
        assert.match(hardOffline.placeholder, /连接已中断，可继续编辑草稿/);
        assert.equal(hardOffline.sendDisabled, true, "硬离线时必须禁用联机发送按钮");
        assert.equal(hardOffline.sendTitle, "连接中断，恢复连接后可发送");
        assert.equal(hardOffline.indicatorText, "连接中断");
        assert.equal(hardOffline.modelMenuHidden, true, "进入硬离线后应干净收起联机浮层，避免残留僵尸菜单");
        assert.equal(hardOffline.offlinePasteDelegatedToTextMenu, true, "硬离线右键粘贴应放行给原生纯文本剪贴板路径");

        // 4) 第 2 轮回归（P1-2）：硬离线状态下存在真实活跃审批卡片（composer-focus）时，在编辑框持续输入草稿绝不触发 blur 踢焦
        try {
          mock.pushEvent({
            method: "remote/requestsChanged",
            params: {
              threadId: "thread-parent-1",
              requestsEpoch: "req-epoch-r2",
              requests: [
                {
                  id: "req-r2-1",
                  method: "item/commandExecution/requestApproval",
                  params: {
                    threadId: "thread-parent-1",
                    turnId: "turn-r2-1",
                    itemId: "item-r2-1",
                    command: "echo test",
                  },
                },
              ],
            },
          });
          await waitFor(`document.querySelector(".composer-dock-stage")?.classList.contains("has-active-approval") === true`);
          await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "touch" }));
          p.focus();
        })()`);
          await waitFor(`document.querySelector(".composer-dock-stage")?.classList.contains("is-approval-collapsed") === true`);
          const hardOfflineApprovalTyping = await cdp.eval(`(() => {
          const dock = document.querySelector(".composer-dock-stage");
          const form = document.getElementById("composer");
          const prompt = document.getElementById("prompt");
          prompt.focus();
          prompt.value = "离线审批期间持续打字草稿";
          prompt.dispatchEvent(new Event("input", { bubbles: true }));
          return {
            promptFocused: document.activeElement === prompt,
            approvalCollapsed: dock?.classList.contains("is-approval-collapsed") === true,
            composerCompacted: form?.classList.contains("is-compact-for-approval") === true,
            draftValue: prompt.value
          };
        })()`);
          assert.equal(hardOfflineApprovalTyping.promptFocused, true, "硬离线且处于审批 composer-focus 时持续输入草稿绝不能触发 prompt.blur() 踢焦");
          assert.equal(hardOfflineApprovalTyping.approvalCollapsed, true, "硬离线刷新 composer 时应保持审批收起态 composer-focus");
          assert.equal(hardOfflineApprovalTyping.composerCompacted, false, "硬离线刷新 composer 时不得压扁编辑区");
          assert.equal(hardOfflineApprovalTyping.draftValue, "离线审批期间持续打字草稿");
        } finally {
          mock.pushEvent({
            method: "remote/requestsChanged",
            params: {
              threadId: "thread-parent-1",
              requestsEpoch: "req-epoch-r2-clear",
              requests: [],
            },
          });
          await cdp.eval(`(async () => {
          const conn = await import("/features/session/connection.js");
          conn.setConnection(true);
          const p = document.getElementById("prompt");
          p.value = "";
          p.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
          await waitFor(`document.querySelector(".composer-dock-stage")?.classList.contains("has-active-approval") === false`);
        }
        assert.equal(cdp.exceptions.length, 0, `手机端网络波动真实浏览器验收不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
      });

      await t.test("真实浏览器验收（UI-006）：Codex 与 Claude 输入 /open item、/openItem、内联标签边界、Esc 退格恢复与插入防复弹", async () => {
        cdp.exceptions.length = 0;
        const claudeThreadId = "claude-11111111-2222-3333-4444-555555555555";
        mock.state.claudeSessionsEnabled = true;
        mock.state.extraInstances = [{ id: "claude:wsl:test", backend: "claude", label: "Claude Test", ready: true, enabled: true }];
        mock.state.extraRecentThreads = [
          {
            id: claudeThreadId,
            title: "Claude Slash 验收",
            backend: "claude",
            instanceId: "claude:wsl:test",
            cwd: "/workspace/demo",
            updatedAt: 1500,
            status: { type: "idle" },
          },
        ];
        mock.state.threads.set(claudeThreadId, {
          id: claudeThreadId,
          title: "Claude Slash 验收",
          backend: "claude",
          instanceId: "claude:wsl:test",
          cwd: "/workspace/demo",
          model: "claude-sonnet-4-6",
          reasoningEffort: "medium",
          status: { type: "idle" },
          hasUnreadTurn: false,
          readOnly: false,
          ephemeral: false,
          capabilities: { subagents: false, sideThreads: false, goalComposer: true, compact: true },
          turns: [
            {
              id: "cl-turn-1",
              status: "completed",
              items: [{ id: "cl-a1", type: "agentMessage", status: "completed", text: "Claude Slash 就绪" }],
            },
          ],
        });
        mock.state.onReadSkills = body => {
          if (body.backend === "claude") {
            return {
              status: 200,
              body: {
                ok: true,
                backend: "claude",
                instanceId: body.instanceId || "claude:wsl:test",
                cwd: "/workspace/demo",
                nativeCapabilities: { compact: true, goal: true },
                data: [
                  {
                    name: "alpha-helper",
                    command: "alpha-helper",
                    path: "claude-skill:alpha-helper",
                    backend: "claude",
                    scope: "native",
                    description: "Helper to open item quickly",
                  },
                  {
                    name: "open-item-details",
                    command: "open-item-details",
                    path: "claude-skill:open-item-details",
                    backend: "claude",
                    scope: "native",
                    description: "Inspect item details",
                  },
                  {
                    name: "open-item",
                    command: "open-item",
                    path: "claude-skill:open-item",
                    backend: "claude",
                    scope: "native",
                    description: "Open target item",
                  },
                  {
                    name: "create-readme",
                    command: "create-readme",
                    path: "claude-skill:create-readme",
                    backend: "claude",
                    scope: "native",
                    description: "Create a README.md file",
                  },
                ],
              },
            };
          }
          return {
            status: 200,
            body: {
              ok: true,
              cwd: "/workspace/demo",
              data: [
                {
                  name: "alpha-helper",
                  path: "/workspace/demo/.codex/skills/alpha-helper/SKILL.md",
                  scope: "project",
                  description: "Helper to open item quickly",
                },
                {
                  name: "open-item-details",
                  path: "/workspace/demo/.codex/skills/open-item-details/SKILL.md",
                  scope: "project",
                  description: "Inspect item details",
                },
                {
                  name: "open-item",
                  path: "/workspace/demo/.codex/skills/open-item/SKILL.md",
                  scope: "project",
                  description: "Open target item",
                },
                {
                  name: "create-readme",
                  path: "/workspace/demo/.codex/skills/create-readme/SKILL.md",
                  scope: "project",
                  description: "Create a README.md file",
                },
                {
                  name: "fai-ops",
                  path: "/workspace/demo/.codex/skills/fai-ops/SKILL.md",
                  scope: "project",
                  description: "Faisco operations",
                },
              ],
            },
          };
        };

        const setPromptAndInput = async text => {
          await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.focus();
          p.value = ${JSON.stringify(text)};
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(p);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
          p.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        };
        const pressKey = async (key, code, vk) => {
          await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk });
          await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk });
        };
        const typeKeys = async text => {
          for (const ch of text) {
            if (ch === " ") {
              await cdp.send("Input.dispatchKeyEvent", {
                type: "keyDown",
                key: " ",
                code: "Space",
                text: " ",
                unmodifiedText: " ",
                windowsVirtualKeyCode: 32,
              });
              await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
            } else if (ch === "/") {
              await cdp.send("Input.dispatchKeyEvent", {
                type: "keyDown",
                key: "/",
                code: "Slash",
                text: "/",
                unmodifiedText: "/",
                windowsVirtualKeyCode: 191,
              });
              await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "/", code: "Slash", windowsVirtualKeyCode: 191 });
            } else {
              const upper = ch.toUpperCase();
              const isLetter = upper >= "A" && upper <= "Z";
              const code = isLetter ? `Key${upper}` : ch >= "0" && ch <= "9" ? `Digit${ch}` : "";
              const vk = isLetter || (ch >= "0" && ch <= "9") ? upper.charCodeAt(0) : 0;
              await cdp.send("Input.dispatchKeyEvent", {
                type: "keyDown",
                key: ch,
                code,
                text: ch,
                unmodifiedText: ch,
                windowsVirtualKeyCode: vk,
              });
              await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch, code, windowsVirtualKeyCode: vk });
            }
          }
        };
        const insertChars = async text => {
          for (const ch of text) {
            await cdp.send("Input.insertText", { text: ch });
          }
        };
        const refocusPromptWithoutEditing = () =>
          cdp.eval(`(async () => {
        const p = document.getElementById("prompt");
        const menu = document.getElementById("skill-menu");
        p.blur();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const hiddenWhileBlurred = menu.hidden;
        let selectionChanges = 0;
        const onSelectionChange = () => { selectionChanges += 1; };
        document.addEventListener("selectionchange", onSelectionChange);
        p.focus();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        document.removeEventListener("selectionchange", onSelectionChange);
        return {
          value: p.value,
          start: p.selectionStart,
          end: p.selectionEnd,
          focused: document.activeElement === p,
          composing: p.editHistory.composing,
          hiddenWhileBlurred,
          hidden: menu.hidden,
          expanded: p.getAttribute("aria-expanded"),
          selectionChanges,
          items: [...menu.querySelectorAll(".skill-options .skill-option strong")].map(n => n.textContent)
        };
      })()`);

        try {
          await cdp.eval(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} })()`);
          await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
          await cdp.navigateAndWaitLoad(`${mock.origin}/index.html`);
          // 等待 WS 建连与首轮启动刷新完全落稳，避免延迟到达的 remote/connected 重刷在输入 /open 中途覆写输入态或关闭斜杠菜单
          await waitFor(`(async () => {
            const st = await import("/core/state.js");
            const reg = await import("/core/pane-registry.js");
            const mp = reg.getMainConversationPane();
            return st.getConnected() === true
              && Boolean(mp && !mp.hasInFlightRead?.())
              && document.querySelectorAll("#sidebar-content .thread-row").length >= 2;
          })()`);
          await cdp.eval(`(async () => {
          const theme = await import("/features/appearance/theme.js");
          const actions = await import("/core/actions.js");
          theme.appearance.sessionTypes = { ...(theme.appearance.sessionTypes || {}), codex: true, claude: true };
          theme.appearance.sessionInstances = { ...(theme.appearance.sessionInstances || {}), "codex:local": true, "claude:wsl:test": true };
          await actions.loadSidebar();
          actions.renderSidebar();
        })()`);
          await waitFor(`document.querySelectorAll("#sidebar-content .thread-row").length >= 3`);

          // 1) Codex 主会话：真实按键流验证 /open -> Space(停顿不关) -> item、/openItem、/oi、查询变更复位高亮、左侧插芯片顺序、跨标签截断、Esc 精确阈值与 ArrowLeft 不闪弹
          await cdp.clickSelector('#sidebar-content .thread-row[data-thread-id="thread-parent-1"] .thread-link');
          await waitFor(`(async () => {
            const reg = await import("/core/pane-registry.js");
            const mp = reg.getMainConversationPane();
            const prompt = document.getElementById("prompt");
            return document.querySelector("main.conversation")?.dataset.threadId === "thread-parent-1"
              && Boolean(mp && !mp.hasInFlightRead?.())
              && Boolean(prompt && !prompt.disabled);
          })()`);
          await cdp.eval(`(() => { const p = document.getElementById("prompt"); p.focus(); })()`);
          // UI-006 新反馈：先停在词尾验证，再独立触发不改选区的焦点恢复，不能靠补空格促成刷新。
          await typeKeys("/open");
          await waitFor(`document.getElementById("prompt")?.value === "/open"
          && document.getElementById("skill-menu")?.hidden === false
          && [...document.querySelectorAll("#skill-menu .skill-option strong")].some(n => n.textContent === "Open Item")`);
          const refocusedSlash = await refocusPromptWithoutEditing();
          assert.deepEqual(
            {
              value: refocusedSlash.value,
              start: refocusedSlash.start,
              end: refocusedSlash.end,
              focused: refocusedSlash.focused,
              composing: refocusedSlash.composing,
              hiddenWhileBlurred: refocusedSlash.hiddenWhileBlurred,
              selectionChanges: refocusedSlash.selectionChanges,
            },
            {
              value: "/open",
              start: 5,
              end: 5,
              focused: true,
              composing: false,
              hiddenWhileBlurred: true,
              selectionChanges: 0,
            },
            "焦点恢复用例必须保留原文及词尾光标，且不能借 selectionchange 触发刷新",
          );
          assert.equal(refocusedSlash.hidden, false, "恢复输入框焦点后 /open 菜单应自行展开，不依赖追加空格");
          assert.equal(refocusedSlash.expanded, "true");
          assert.ok(refocusedSlash.items.includes("Open Item"));
          await typeKeys(" ");
          const afterSpacePause = await waitFor(`(() => {
          const p = document.getElementById("prompt");
          const menu = document.getElementById("skill-menu");
          if (!p || !menu || menu.hidden || p.value !== "/open ") return null;
          const items = [...menu.querySelectorAll(".skill-options .skill-option strong")].map(n => n.textContent);
          return items.length ? items : null;
        })()`);
          assert.ok(afterSpacePause.includes("Open Item"), "真实敲击 Space 停在 `/open ` 时菜单必须保持打开且包含 Open Item");

          await typeKeys("item");
          const codexSpaceLabels = await waitFor(`(() => {
          const menu = document.getElementById("skill-menu");
          if (!menu || menu.hidden) return null;
          const items = [...menu.querySelectorAll(".skill-options .skill-option strong")].map(n => n.textContent);
          return items.length === 3 && items[0] === "Open Item" ? items : null;
        })()`);
          assert.deepEqual(codexSpaceLabels, ["Open Item", "Open Item Details", "Alpha Helper"], "Codex 真实键入 /open item 应按名称得分优先于描述排序");

          await setPromptAndInput("/openItem");
          const codexCamelLabels = await waitFor(`(() => {
          const menu = document.getElementById("skill-menu");
          if (!menu || menu.hidden) return null;
          const items = [...menu.querySelectorAll(".skill-options .skill-option strong")].map(n => n.textContent);
          return items.length === 2 ? items : null;
        })()`);
          assert.deepEqual(codexCamelLabels, ["Open Item", "Open Item Details"], "Codex /openItem 应命中连写且不误中仅描述项");

          await setPromptAndInput("/oi");
          const codexAcronymLabels = await waitFor(`(() => {
          const menu = document.getElementById("skill-menu");
          if (!menu || menu.hidden) return null;
          const items = [...menu.querySelectorAll(".skill-options .skill-option strong")].map(n => n.textContent);
          return items.length === 2 && items[0] === "Open Item" ? items : null;
        })()`);
          assert.deepEqual(codexAcronymLabels, ["Open Item", "Open Item Details"], "Codex /oi 词首缩写应按匹配得分排序");

          // 查询变更必须重置高亮索引：先在 `/` 下移两格，再输入 `open item` 按 Enter，仍须选中排首位的 Open Item
          await setPromptAndInput("/");
          await waitFor(`document.getElementById("skill-menu")?.hidden === false`);
          await pressKey("ArrowDown", "ArrowDown", 40);
          await pressKey("ArrowDown", "ArrowDown", 40);
          await typeKeys("open item");
          await waitFor(`document.querySelector('#skill-menu .skill-option.active strong')?.textContent === "Open Item"`);
          await pressKey("Enter", "Enter", 13);
          const afterCodexSelect = await waitFor(`(() => {
          const p = document.getElementById("prompt");
          const menu = document.getElementById("skill-menu");
          const token = p?.querySelector(".inline-skill");
          if (!token || !menu?.hidden) return null;
          return {
            text: p.value,
            label: token.textContent,
            name: token.dataset.skillName,
            path: token.dataset.skillPath,
            openable: token.dataset.skillOpenable
          };
        })()`);
          assert.equal(afterCodexSelect.text, " ", "Codex 选中 /open item 应替换为内联标签并自动补 1 个真实尾空格");
          assert.equal(afterCodexSelect.label, "Open Item");
          assert.equal(afterCodexSelect.name, "open-item");
          assert.equal(afterCodexSelect.path, "/workspace/demo/.codex/skills/open-item/SKILL.md");
          assert.equal(afterCodexSelect.openable, "true");

          // Ctrl+Z 一步原子撤回标签与尾空格还原 `/open item`，Ctrl+Y 完整重做恢复
          await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "z", code: "KeyZ", modifiers: 2, windowsVirtualKeyCode: 90 });
          await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "z", code: "KeyZ", modifiers: 2, windowsVirtualKeyCode: 90 });
          await waitFor(`document.getElementById("prompt")?.value === "/open item" && document.querySelectorAll("#prompt .inline-skill").length === 0`);
          await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "y", code: "KeyY", modifiers: 2, windowsVirtualKeyCode: 89 });
          await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "y", code: "KeyY", modifiers: 2, windowsVirtualKeyCode: 89 });
          await waitFor(`document.getElementById("prompt")?.value === " " && document.querySelectorAll("#prompt .inline-skill").length === 1`);

          // 在已有 [Open Item] 芯片正左侧触发 `/create readme` 并选中：新芯片必须排在原芯片左侧，两标签间自动补真实空格
          // ProseMirror 在 Ctrl+Y 后有 50ms suppressChanges 窗口，期间 selectionchange 会被 sync() 覆写回旧选区；
          // 轮询设置并确认 DOM 光标稳定位于芯片之前且 ProseMirror 选区已同步到 selectionStart===0 再键入。
          await waitFor(`(() => {
          const p = document.getElementById("prompt");
          if (document.activeElement !== p) p.focus();
          const token = p.querySelector(".inline-skill");
          if (!token?.parentNode) return false;
          const sel = window.getSelection();
          if (sel?.rangeCount && sel.isCollapsed && sel.getRangeAt(0).comparePoint(token, 0) === 1 && p.selectionStart === 0) {
            return true;
          }
          const range = document.createRange();
          range.setStartBefore(token);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
          return false;
        })()`);
          await typeKeys("/create readme");
          await waitFor(`document.querySelector('#skill-menu .skill-option.active strong')?.textContent === "Create Readme"`);
          await pressKey("Enter", "Enter", 13);
          const orderedChips = await waitFor(`(() => {
          const p = document.getElementById("prompt");
          const menu = document.getElementById("skill-menu");
          const chips = [...(p?.querySelectorAll(".inline-skill") || [])].map(n => n.textContent);
          return menu?.hidden && chips.length === 2 ? { chips, text: p.value } : null;
        })()`);
          assert.deepEqual(orderedChips.chips, ["Create Readme", "Open Item"], "在已有 Skill 左侧插入新 Skill 必须保持 [新芯片][原芯片] 顺序");
          assert.equal(orderedChips.text, "  ", "在已有 Skill 左侧插入新 Skill 须在两标签之间自动补 1 个真实空格");

          // 点击编辑区 Skill 标签在右侧文件面板打开 SKILL.md，且复制/粘贴往返无损还原标签
          const openedSkillFiles = [];
          mock.state.onWorkspaceFile = body => {
            openedSkillFiles.push(body.path);
            return {
              status: 200,
              body: {
                ok: true,
                kind: "text",
                root: "/workspace",
                path: body.path || "",
                content: "# Open Item Skill\n",
                revision: "skill-rev-1",
                totalLines: 1,
                lines: ["# Open Item Skill"],
              },
            };
          };
          await cdp.clickSelector('#prompt .inline-skill[data-skill-name="open-item"]');
          await waitFor(`!!document.querySelector(".workspace-reader:not([hidden])")`);
          assert.ok(
            openedSkillFiles.some(p => p.includes("open-item/SKILL.md")),
            `点击编辑区 Skill 标签应在右侧文件面板请求 SKILL.md，实测：${JSON.stringify(openedSkillFiles)}`,
          );

          // 复制编辑区含 [Open Item] 选区并粘贴还原，以及纯文本 [$create-readme](.../SKILL.md) 粘贴还原
          const roundtrip = await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.focus();
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(p);
          sel.removeAllRanges();
          sel.addRange(range);
          const copied = {};
          const copyEvt = new Event("copy", { bubbles: true, cancelable: true });
          Object.defineProperty(copyEvt, "clipboardData", {
            value: { setData: (k, v) => { copied[k] = v; } }
          });
          p.dispatchEvent(copyEvt);
          p.value = "";
          p.focus();
          const r2 = document.createRange();
          r2.selectNodeContents(p);
          r2.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r2);
          const pasteHtmlEvt = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(pasteHtmlEvt, "clipboardData", {
            value: { getData: k => copied[k] || "", items: [], files: [] }
          });
          p.dispatchEvent(pasteHtmlEvt);
          const afterHtml = [...p.querySelectorAll(".inline-skill")].map(n => n.dataset.skillName);

          // 再测试纯文本 Markdown Skill 链接粘贴还原
          p.value = "";
          const r3 = document.createRange();
          r3.selectNodeContents(p);
          r3.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r3);
          const pastePlainEvt = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(pastePlainEvt, "clipboardData", {
            value: {
              getData: k => k === "text/plain" ? "请用 [$create-readme](/workspace/demo/.codex/skills/create-readme/SKILL.md) 整理" : "",
              items: [], files: []
            }
          });
          p.dispatchEvent(pastePlainEvt);
          const afterPlainChips = [...p.querySelectorAll(".inline-skill")].map(n => n.dataset.skillName);
          const afterPlainText = p.value;

          // 恢复两张芯片供后续跨芯片测试继续使用
          p.value = "";
          const r4 = document.createRange();
          r4.selectNodeContents(p);
          r4.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r4);
          const restoreEvt = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(restoreEvt, "clipboardData", {
            value: { getData: k => copied[k] || "", items: [], files: [] }
          });
          p.dispatchEvent(restoreEvt);
          return { copied, afterHtml, afterPlainChips, afterPlainText };
        })()`);
          assert.ok(roundtrip.copied["text/plain"]?.includes("Open Item"), "复制纯文本应包含人类可读显示名");
          assert.ok(roundtrip.copied["text/html"]?.includes('data-skill-name="open-item"'), "复制 HTML 应携带 data-skill-name");
          assert.deepEqual(roundtrip.afterHtml, ["create-readme", "open-item"], "粘贴复制的 HTML 必须无损还原两枚 Skill 标签");
          assert.deepEqual(roundtrip.afterPlainChips, ["create-readme"], "粘贴 Markdown [$create-readme](...SKILL.md) 必须还原为 Skill 标签");
          assert.equal(roundtrip.afterPlainText, "请用  整理");

          // 推送一条含 Skill 的用户消息，验收气泡内 .message-skill[data-skill-interactive=true] 点击打开 SKILL.md 与气泡 HTML 粘贴回编辑区
          openedSkillFiles.length = 0;
          mock.pushEvent({
            method: "item/completed",
            params: {
              threadId: "thread-parent-1",
              turnId: "p-turn-skill-chip",
              item: {
                id: "p-u-skill-chip",
                type: "userMessage",
                status: "completed",
                content: [
                  { type: "text", text: "$open-item 检查一下这段实现" },
                  { type: "skill", name: "open-item", path: "/workspace/demo/.codex/skills/open-item/SKILL.md" },
                ],
              },
            },
          });
          const bubbleSkillMeta = await waitFor(`(() => {
          const el = document.querySelector('#messages .user-bubble .message-skill[data-skill-interactive="true"]');
          if (!el) return null;
          return {
            name: el.dataset.skillName,
            path: el.dataset.skillPath,
            hasTitle: el.hasAttribute("title"),
            ariaLabel: el.getAttribute("aria-label"),
            html: el.outerHTML
          };
        })()`);
          assert.equal(bubbleSkillMeta.name, "open-item");
          assert.equal(bubbleSkillMeta.path, "/workspace/demo/.codex/skills/open-item/SKILL.md");
          assert.equal(bubbleSkillMeta.hasTitle, false, "用户气泡 .message-skill 不得保留原生 title");
          assert.equal(bubbleSkillMeta.ariaLabel, "Skill：Open Item");
          await cdp.clickSelector('#messages .user-bubble .message-skill[data-skill-interactive="true"]');
          await waitFor(`!!document.querySelector(".workspace-reader:not([hidden])")`);
          await waitFor(() => openedSkillFiles.some(p => p.includes("open-item/SKILL.md")));
          assert.ok(
            openedSkillFiles.some(p => p.includes("open-item/SKILL.md")),
            `点击用户气泡 Skill 标签应打开 SKILL.md，实测：${JSON.stringify(openedSkillFiles)}`,
          );

          // 第 1 轮审查真浏览器回归：P1-5 非末行行尾(\n前)自动补空格、P1-7 纯重复粘贴不误删原选区 & 混合重复不吞字、P1-8 剪切不越过右侧芯片
          const r1BrowserChecks = await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.focus();
          const sel = window.getSelection();
          // (a) 验证当前两枚芯片 [Create Readme] [Open Item] ，选中第一枚芯片及其后空格剪切，光标必须停在 [Open Item] 左侧
          const chipsBeforeCut = [...p.querySelectorAll(".inline-skill")];
          const cutRange = document.createRange();
          cutRange.setStartBefore(chipsBeforeCut[0]);
          cutRange.setEndBefore(chipsBeforeCut[1]);
          sel.removeAllRanges();
          sel.addRange(cutRange);
          const cutData = {};
          const cutEvt = new Event("cut", { bubbles: true, cancelable: true });
          Object.defineProperty(cutEvt, "clipboardData", { value: { setData: (k, v) => { cutData[k] = v; } } });
          p.dispatchEvent(cutEvt);
          const remainingChip = p.querySelector(".inline-skill");
          const afterCutRange = sel.rangeCount ? sel.getRangeAt(0) : null;
          const caretBeforeRemaining = !!remainingChip && !!afterCutRange
            && (afterCutRange.comparePoint(remainingChip, 0) >= 0);

          // (b) 保留 [Open Item] 并追加 "keep-me"，选中 "keep-me" 后粘贴纯重复 [Open Item] HTML -> "keep-me" 不得被误删
          p.setRangeText("keep-me", p.value.length, p.value.length, "end");
          const firstPara = p.querySelector("p") || p;
          const textNodeAfter = firstPara.lastChild;
          const dupSelRange = document.createRange();
          dupSelRange.setStart(textNodeAfter, textNodeAfter.data.indexOf("keep-me"));
          dupSelRange.setEnd(textNodeAfter, textNodeAfter.data.length);
          sel.removeAllRanges();
          sel.addRange(dupSelRange);
          const dupHtml = '<span class="inline-skill" data-elves-skill="1" data-skill-name="open-item" data-skill-path="/workspace/demo/.codex/skills/open-item/SKILL.md" data-skill-display-name="Open Item">Open Item</span>';
          const dupPasteEvt = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(dupPasteEvt, "clipboardData", {
            value: { getData: k => k === "text/html" ? dupHtml : "Open Item", items: [], files: [] }
          });
          p.dispatchEvent(dupPasteEvt);
          const preservedAfterPureDup = p.value;

          // (c) 光标移至末尾粘贴混合重复 "[Open Item] 检查" -> 回填显示名不吞字
          const endRange = document.createRange();
          endRange.selectNodeContents(p);
          endRange.collapse(false);
          sel.removeAllRanges();
          sel.addRange(endRange);
          const mixedDupEvt = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(mixedDupEvt, "clipboardData", {
            value: { getData: k => k === "text/html" ? dupHtml + " 检查" : "Open Item 检查", items: [], files: [] }
          });
          p.dispatchEvent(mixedDupEvt);
          const textAfterMixedDup = p.value;

          // 恢复两枚芯片 [Create Readme] [Open Item] 供后续测试使用
          const rRestore = document.createRange();
          rRestore.selectNodeContents(p);
          sel.removeAllRanges();
          sel.addRange(rRestore);
          const bothHtml = '<span class="inline-skill" data-elves-skill="1" data-skill-name="create-readme" data-skill-path="/workspace/demo/.codex/skills/create-readme/SKILL.md" data-skill-display-name="Create Readme">Create Readme</span> '
            + dupHtml + ' ';
          const restoreBoth = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(restoreBoth, "clipboardData", {
            value: { getData: k => k === "text/html" ? bothHtml : "Create Readme Open Item ", items: [], files: [] }
          });
          p.dispatchEvent(restoreBoth);
          return { caretBeforeRemaining, preservedAfterPureDup, textAfterMixedDup };
        })()`);
          assert.equal(r1BrowserChecks.caretBeforeRemaining, true, "剪切删至紧邻右侧未选中 Skill 时，光标必须停在其左侧而非越过");
          assert.ok(
            r1BrowserChecks.preservedAfterPureDup.includes("keep-me"),
            `纯重复 Skill 粘贴绝不得误删原选中文字，实测：${r1BrowserChecks.preservedAfterPureDup}`,
          );
          assert.ok(
            r1BrowserChecks.textAfterMixedDup.includes("Open Item 检查"),
            `混合正文粘贴重复 Skill 须回填显示名防吞字，实测：${r1BrowserChecks.textAfterMixedDup}`,
          );

          // P1-5 真浏览器验证：多行第一行行尾（右侧为 \n）插入 Skill 必须自动补 1 个真实空格
          await setPromptAndInput("/open\n第二行");
          await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.focus();
          const sel = window.getSelection();
          const r = document.createRange();
          const line1Text = (p.querySelector("p") || p).firstChild;
          r.setStart(line1Text, 5);
          r.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r);
        })()`);
          await waitFor(`document.getElementById("skill-menu")?.hidden === false`);
          await pressKey("Enter", "Enter", 13);
          const multilineRes = await waitFor(`(() => {
          const p = document.getElementById("prompt");
          const menu = document.getElementById("skill-menu");
          return menu?.hidden && p?.querySelector(".inline-skill") ? p.value : null;
        })()`);
          assert.equal(multilineRes, " \n第二行", "多行第一行行尾（紧邻 \\n）插入 Codex Skill 必须自动补 1 个真实尾空格");

          // 第 2 轮审查真浏览器回归：历史气泡右键复制富文本 Skill + HTTP 降级右键剪切不丢选区
          const r2BrowserChecks = await cdp.eval(`(async () => {
          const bubbleSkill = document.querySelector('#messages .user-bubble .message-skill[data-skill-interactive="true"]');
          const sel = window.getSelection();
          const bRange = document.createRange();
          bRange.selectNode(bubbleSkill);
          sel.removeAllRanges();
          sel.addRange(bRange);
          let writtenRich = null;
          let resolveWritten = null;
          const writtenDone = new Promise(resolve => { resolveWritten = resolve; });
          const origClip = navigator.clipboard;
          const origClipboardItem = window.ClipboardItem;
          // 拦截右键菜单复制，验证气泡选区经右键菜单“复制”同时写入 text/plain 与 data-skill-* HTML
          window.ClipboardItem = class MockClipboardItem {
            constructor(map) { this.map = map; }
          };
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
              write: async items => {
                writtenRich = {
                  plain: await items[0].map["text/plain"].text(),
                  html: await items[0].map["text/html"].text()
                };
                resolveWritten?.();
              },
              writeText: async () => {},
              read: async () => []
            }
          });
          const rect = bubbleSkill.getBoundingClientRect();
          bubbleSkill.dispatchEvent(new MouseEvent("contextmenu", {
            bubbles: true, cancelable: true, clientX: rect.left + 4, clientY: rect.top + 4
          }));
          const copyBtn = [...document.querySelectorAll('#active-popup .menu-item')].find(el => el.textContent.includes("复制"));
          copyBtn?.click();
          await writtenDone;

          // 验证 handleContextMenuCut 在 HTTP 降级（textarea 抢走选区）后仍精准删除所选 Skill
          const p = document.getElementById("prompt");
          p.focus();
          const cutSelRange = document.createRange();
          cutSelRange.selectNodeContents(p);
          sel.removeAllRanges();
          sel.addRange(cutSelRange);
          const snapRange = cutSelRange.cloneRange();
          // 模拟无 navigator.clipboard.write，触发 copyText 临时 textarea 清空原选区
          Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
          await p.handleContextMenuCut({ snapshot: { range: snapRange } });
          const afterHttpCut = { chips: p.querySelectorAll(".inline-skill").length, value: p.value };

          Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClip });
          window.ClipboardItem = origClipboardItem;
          return { writtenRich, afterHttpCut };
        })()`);
          assert.ok(
            r2BrowserChecks.writtenRich?.html?.includes('data-skill-name="open-item"'),
            "历史用户气泡右键菜单复制必须写入带 data-skill-name 的富文本 HTML",
          );
          assert.equal(r2BrowserChecks.writtenRich?.plain, "Open Item");
          assert.equal(r2BrowserChecks.afterHttpCut.chips, 0, "HTTP 降级右键剪切（copyText 临时 textarea 破坏原选区后）仍须精准删除选中 Skill");
          assert.equal(r2BrowserChecks.afterHttpCut.value, "", "HTTP 降级右键剪切后应清空所选文本");

          // 第 3 轮审查真浏览器回归：单气泡内纯文字全选复制保留富文本、半选回退纯文本、0 字符边界擦边不伪造 Skill
          const r3BrowserChecks = await cdp.eval(`(async () => {
          const bubbleSkill = document.querySelector('#messages .user-bubble .message-skill[data-skill-interactive="true"]');
          const nameNode = bubbleSkill?.querySelector(".inline-skill-name")?.firstChild;
          const afterText = bubbleSkill?.nextSibling;
          const sel = window.getSelection();
          const origClip = navigator.clipboard;
          const origClipboardItem = window.ClipboardItem;
          window.ClipboardItem = class MockClipboardItem {
            constructor(map) { this.map = map; }
          };
          let lastRich = null;
          let lastPlain = null;
          let resolveCopy = null;
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
              write: async items => {
                lastRich = {
                  plain: await items[0].map["text/plain"].text(),
                  html: await items[0].map["text/html"].text()
                };
                resolveCopy?.();
              },
              writeText: async text => {
                lastPlain = text;
                resolveCopy?.();
              },
              read: async () => []
            }
          });
          const triggerContextCopy = async (range, targetEl = bubbleSkill) => {
            lastRich = null;
            lastPlain = null;
            const copyDone = new Promise(resolve => { resolveCopy = resolve; });
            sel.removeAllRanges();
            sel.addRange(range);
            const rects = [...range.getClientRects()].filter(r => r.width > 0 || r.height > 0);
            const rect = rects[0] || targetEl.getBoundingClientRect();
            targetEl.dispatchEvent(new MouseEvent("contextmenu", {
              bubbles: true, cancelable: true, clientX: rect.left + Math.max(2, rect.width / 2), clientY: rect.top + Math.max(2, rect.height / 2)
            }));
            const copyBtn = [...document.querySelectorAll('#active-popup .menu-item')].find(el => el.textContent.includes("复制"));
            copyBtn?.click();
            await copyDone;
            return { rich: lastRich, plain: lastPlain };
          };

          // (1) R3 P1-1：仅选中 .inline-skill-name 内部完整文本节点（无外层节点）
          const rInnerFull = document.createRange();
          rInnerFull.setStart(nameNode, 0);
          rInnerFull.setEnd(nameNode, nameNode.data.length);
          const innerFullCopy = await triggerContextCopy(rInnerFull, bubbleSkill.querySelector(".inline-skill-name"));

          // (2) R3 P1-1 半选保护：仅选中 "Open" 4 字符
          const rInnerPartial = document.createRange();
          rInnerPartial.setStart(nameNode, 0);
          rInnerPartial.setEnd(nameNode, 4);
          const innerPartialCopy = await triggerContextCopy(rInnerPartial, bubbleSkill.querySelector(".inline-skill-name"));

          // (3) R3 P1-2：从气泡标签尾边界（0 文字）跨选到后续正文 " 检查" -> 绝不伪造整枚 Skill
          const rGrazed = document.createRange();
          rGrazed.setStart(bubbleSkill, bubbleSkill.childNodes.length);
          rGrazed.setEnd(afterText, Math.min(3, afterText.data.length));
          const grazedCopy = await triggerContextCopy(rGrazed, bubbleSkill.parentElement);

          // (4) R3 P1-2 HTML 粘贴 0 字符空壳不生成芯片
          const p = document.getElementById("prompt");
          p.value = "";
          p.focus();
          const rEmptyPaste = document.createRange();
          rEmptyPaste.selectNodeContents(p);
          rEmptyPaste.collapse(true);
          sel.removeAllRanges();
          sel.addRange(rEmptyPaste);
          const grazedHtml = 'hello <span class="inline-skill message-skill" data-skill-name="open-item" data-skill-path="/workspace/demo/.codex/skills/open-item/SKILL.md" data-skill-display-name="Open Item"><span class="inline-skill-icon"></span></span>';
          const grazedPasteEvt = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(grazedPasteEvt, "clipboardData", {
            value: { getData: k => k === "text/html" ? grazedHtml : "hello ", items: [], files: [] }
          });
          p.dispatchEvent(grazedPasteEvt);
          const afterGrazedPaste = { chips: p.querySelectorAll(".inline-skill").length, value: p.value };

          Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClip });
          window.ClipboardItem = origClipboardItem;
          return { innerFullCopy, innerPartialCopy, grazedCopy, afterGrazedPaste };
        })()`);
          assert.ok(r3BrowserChecks.innerFullCopy.rich?.html?.includes('data-skill-name="open-item"'), "单气泡内纯文字全选右键复制必须保留富文本 Skill HTML");
          assert.equal(r3BrowserChecks.innerFullCopy.rich?.plain, "Open Item");
          assert.equal(r3BrowserChecks.innerPartialCopy.rich, null, "单气泡内半选文字不得写入 Skill 富文本");
          assert.equal(r3BrowserChecks.innerPartialCopy.plain, "Open");
          assert.equal(r3BrowserChecks.grazedCopy.rich, null, "跨节点拖选仅擦到标签 0 字符边界不得伪造 Skill 富文本");
          assert.equal(r3BrowserChecks.grazedCopy.plain?.includes("Open Item"), false, "擦边 0 字符选区纯文本复制不得凭空拼出 Open Item");
          assert.equal(r3BrowserChecks.afterGrazedPaste.chips, 0, "粘贴 0 字符 .message-skill 图标空壳不得生成 Skill 芯片");

          // 第 4 轮审查真浏览器回归：#prompt 单芯片内层纯文字复制/剪切、半选/0 字符擦边保护、跨芯片替换不漂移、仅框选芯片不误弹 Slash
          const r4BrowserChecks = await cdp.eval(`(async () => {
          const p = document.getElementById("prompt");
          const sel = window.getSelection();
          const pasteHtmlIntoEmpty = (html, plain) => {
            p.value = "";
            p.focus();
            const r = document.createRange();
            r.selectNodeContents(p);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
            const evt = new Event("paste", { bubbles: true, cancelable: true });
            Object.defineProperty(evt, "clipboardData", {
              value: { getData: k => k === "text/html" ? html : plain, items: [], files: [] }
            });
            p.dispatchEvent(evt);
          };
          const openItemHtml = '<span class="inline-skill" data-elves-skill="1" data-skill-name="open-item" data-skill-path="/workspace/demo/.codex/skills/open-item/SKILL.md" data-skill-display-name="Open Item">Open Item</span>';
          const createReadmeHtml = '<span class="inline-skill" data-elves-skill="1" data-skill-name="create-readme" data-skill-path="/workspace/demo/.codex/skills/create-readme/SKILL.md" data-skill-display-name="Create Readme">Create Readme</span>';

          // (1) #prompt 单芯片内层纯文字全选 copy / 半选 copy / 尾缘 0 字符擦边 copy + 单芯片内层全选 cut 删除
          pasteHtmlIntoEmpty(openItemHtml + " 检查", "Open Item 检查");
          const chip1 = p.querySelector(".inline-skill");
          const nameNode1 = chip1.querySelector(".inline-skill-name").firstChild;
          const afterNode1 = chip1.nextSibling;

          const dispatchClip = (type, range) => {
            sel.removeAllRanges();
            sel.addRange(range);
            const data = {};
            const evt = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperty(evt, "clipboardData", { value: { clearData: () => {}, setData: (k, v) => { data[k] = v; } } });
            p.dispatchEvent(evt);
            return { prevented: evt.defaultPrevented, data };
          };

          const rPromptFull = document.createRange();
          rPromptFull.setStart(nameNode1, 0);
          rPromptFull.setEnd(nameNode1, nameNode1.data.length);
          const promptFullCopy = dispatchClip("copy", rPromptFull);

          const rPromptPartial = document.createRange();
          rPromptPartial.setStart(nameNode1, 5);
          rPromptPartial.setEnd(afterNode1, afterNode1.data.length);
          const promptPartialCopy = dispatchClip("copy", rPromptPartial);

          const rPromptGrazed = document.createRange();
          rPromptGrazed.setStart(chip1, chip1.childNodes.length);
          rPromptGrazed.setEnd(afterNode1, afterNode1.data.length);
          const promptGrazedCopy = dispatchClip("copy", rPromptGrazed);

          // 单芯片内层纯文字全选 cut 必须真实移除芯片
          const rPromptFullCut = document.createRange();
          rPromptFullCut.setStart(nameNode1, 0);
          rPromptFullCut.setEnd(nameNode1, nameNode1.data.length);
          const promptFullCut = dispatchClip("cut", rPromptFullCut);
          const afterSingleChipCut = { chips: p.querySelectorAll(".inline-skill").length, value: p.value };

          // (2) 标签尾缘 0 字符擦边替换不得误删芯片
          pasteHtmlIntoEmpty(openItemHtml + " 检查", "Open Item 检查");
          const chip2 = p.querySelector(".inline-skill");
          const afterNode2 = chip2.nextSibling;
          const rTailGrazeReplace = document.createRange();
          rTailGrazeReplace.setStart(chip2, chip2.childNodes.length);
          rTailGrazeReplace.setEnd(afterNode2, afterNode2.data.length);
          sel.removeAllRanges();
          sel.addRange(rTailGrazeReplace);
          p.setRangeText("修改", p.selectionStart, p.selectionEnd, "end");
          const afterTailGrazeReplace = {
            chips: [...p.querySelectorAll(".inline-skill")].map(n => n.dataset.skillName),
            value: p.value
          };

          // (3) 跨芯片替换：[Create Readme]123456[Open Item]abcdef 从第 1 芯片内选至 "123456" 末尾替换为 "X" -> [Open Item] 停在 X 后、abcdef 前
          pasteHtmlIntoEmpty(createReadmeHtml + "123456" + openItemHtml + "abcdef", "Create Readme123456Open Itemabcdef");
          const chips3 = [...p.querySelectorAll(".inline-skill")];
          const firstChipName = chips3[0].querySelector(".inline-skill-name").firstChild;
          const midText = chips3[0].nextSibling;
          const rCrossChip = document.createRange();
          rCrossChip.setStart(firstChipName, 0);
          rCrossChip.setEnd(midText, midText.data.length);
          sel.removeAllRanges();
          sel.addRange(rCrossChip);
          p.setRangeText("X", p.selectionStart, p.selectionEnd, "end");
          const crossPara = p.querySelector("p") || p;
          const crossChipOrder = [...crossPara.childNodes]
            .filter(n => n.nodeType === 3 || n.classList?.contains("inline-skill"))
            .map(n => n.nodeType === 3 ? n.data : "[" + n.dataset.skillName + "]")
            .join("");

          // (4) 仅框选紧跟 /open 右侧的 [Open Item] 芯片（DOM 非折叠但 start === end === 5）不得误弹 Slash 菜单
          pasteHtmlIntoEmpty("/open" + openItemHtml, "/openOpen Item");
          const chip4 = p.querySelector(".inline-skill");
          const rSelectChipOnly = document.createRange();
          rSelectChipOnly.selectNode(chip4);
          sel.removeAllRanges();
          sel.addRange(rSelectChipOnly);
          p.dispatchEvent(new Event("select", { bubbles: true }));
          document.dispatchEvent(new Event("selectionchange"));
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const menuHiddenOnChipSelect = document.getElementById("skill-menu")?.hidden === true;

          return {
            promptFullCopy,
            promptPartialCopy,
            promptGrazedCopy,
            promptFullCut,
            afterSingleChipCut,
            afterTailGrazeReplace,
            crossChipOrder,
            menuHiddenOnChipSelect
          };
        })()`);
          assert.ok(
            r4BrowserChecks.promptFullCopy.prevented && r4BrowserChecks.promptFullCopy.data["text/html"]?.includes('data-skill-name="open-item"'),
            "#prompt 内单芯片纯文字全选复制必须保留富文本 Skill HTML",
          );
          assert.equal(r4BrowserChecks.promptFullCopy.data["text/plain"], "Open Item");
          assert.equal(
            Boolean(r4BrowserChecks.promptPartialCopy.data["text/html"]?.includes("data-skill-name")),
            false,
            "#prompt 内半选芯片跨正文复制不得伪造完整 Skill",
          );
          assert.equal(
            Boolean(r4BrowserChecks.promptPartialCopy.data["text/plain"]?.includes("Open Item")),
            false,
            "#prompt 内半选芯片跨正文复制纯文本不得伪造 Open Item",
          );
          assert.equal(
            Boolean(r4BrowserChecks.promptGrazedCopy.data["text/html"]?.includes("data-skill-name")),
            false,
            "#prompt 内尾缘 0 字符擦边复制不得伪造整枚 Skill",
          );
          assert.equal(
            Boolean(r4BrowserChecks.promptGrazedCopy.data["text/plain"]?.includes("Open Item")),
            false,
            "#prompt 内尾缘 0 字符擦边复制纯文本不得伪造 Open Item",
          );
          assert.ok(
            r4BrowserChecks.promptFullCut.prevented && r4BrowserChecks.promptFullCut.data["text/html"]?.includes('data-skill-name="open-item"'),
            "#prompt 单芯片纯文字全选剪切必须写入富文本 Skill HTML",
          );
          assert.equal(r4BrowserChecks.afterSingleChipCut.chips, 0, "#prompt 单芯片纯文字全选剪切必须真实删除该芯片");
          assert.equal(r4BrowserChecks.afterSingleChipCut.value, " 检查");
          assert.deepEqual(r4BrowserChecks.afterTailGrazeReplace.chips, ["open-item"], "#prompt 标签尾缘 0 字符擦边替换不得误删芯片");
          assert.equal(r4BrowserChecks.afterTailGrazeReplace.value, "修改");
          assert.equal(r4BrowserChecks.crossChipOrder, "X[open-item]abcdef", "#prompt 跨芯片选区替换不得污染后续芯片偏移导致漂移进正文中间");
          assert.equal(r4BrowserChecks.menuHiddenOnChipSelect, true, "仅框选紧跟 /open 右侧的 0 字符内联 Skill 芯片时不得误触发 Slash 菜单");

          // 第 5 轮终审真浏览器回归：芯片半选起/止对称不误删、handleContextMenuCut 同源 cutRange 校验
          const r5BrowserChecks = await cdp.eval(`(async () => {
          const p = document.getElementById("prompt");
          const sel = window.getSelection();
          const pasteHtmlIntoEmpty = (html, plain) => {
            p.value = "";
            p.focus();
            const r = document.createRange();
            r.selectNodeContents(p);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
            const evt = new Event("paste", { bubbles: true, cancelable: true });
            Object.defineProperty(evt, "clipboardData", {
              value: { getData: k => k === "text/html" ? html : plain, items: [], files: [] }
            });
            p.dispatchEvent(evt);
          };
          const openItemHtml = '<span class="inline-skill" data-elves-skill="1" data-skill-name="open-item" data-skill-path="/workspace/demo/.codex/skills/open-item/SKILL.md" data-skill-display-name="Open Item">Open Item</span>';
          const createReadmeHtml = '<span class="inline-skill" data-elves-skill="1" data-skill-name="create-readme" data-skill-path="/workspace/demo/.codex/skills/create-readme/SKILL.md" data-skill-display-name="Create Readme">Create Readme</span>';

          // (1) R5 P1-1a：跨“半选芯片 1 + 完整芯片 2”按 Ctrl+X -> 保留半选芯片 1、仅剪走完整芯片 2
          pasteHtmlIntoEmpty(openItemHtml + " 检查 " + createReadmeHtml, "Open Item 检查 Create Readme");
          const chips = [...p.querySelectorAll(".inline-skill")];
          const firstName = chips[0].querySelector(".inline-skill-name").firstChild;
          const rHalfCross = document.createRange();
          rHalfCross.setStart(firstName, 5);
          rHalfCross.setEndAfter(chips[1]);
          sel.removeAllRanges();
          sel.addRange(rHalfCross);
          const halfCrossClip = {};
          const cutEvt = new Event("cut", { bubbles: true, cancelable: true });
          Object.defineProperty(cutEvt, "clipboardData", { value: { setData: (k, v) => { halfCrossClip[k] = v; } } });
          p.dispatchEvent(cutEvt);
          const afterHalfCrossCut = {
            chips: [...p.querySelectorAll(".inline-skill")].map(n => n.dataset.skillName),
            value: p.value,
            clipHtml: halfCrossClip["text/html"] || ""
          };

          // (2) R5 P1-1b：单芯片双击后半词 5..9 执行 setRangeText("") -> 完整保留芯片（与前半词 0..4 对称）
          pasteHtmlIntoEmpty(openItemHtml + " 检查", "Open Item 检查");
          const chipOnly = p.querySelector(".inline-skill");
          const nameOnly = chipOnly.querySelector(".inline-skill-name").firstChild;
          const rSecondHalf = document.createRange();
          rSecondHalf.setStart(nameOnly, 5);
          rSecondHalf.setEnd(nameOnly, nameOnly.data.length);
          sel.removeAllRanges();
          sel.addRange(rSecondHalf);
          p.setRangeText("", p.selectionStart, p.selectionEnd, "start");
          const afterSecondHalfCut = {
            chips: [...p.querySelectorAll(".inline-skill")].map(n => n.dataset.skillName),
            value: p.value
          };

          // (3) R5 P2-2：handleContextMenuCut 以 snapshot.range 为单一权威源（即使 window.getSelection 已漂移到 "abc"），以及折叠 snapshot 回退活选区
          const origClip = navigator.clipboard;
          const origClipboardItem = window.ClipboardItem;
          window.ClipboardItem = class MockClipboardItem { constructor(map) { this.map = map; } };
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { write: async () => {}, writeText: async () => {}, read: async () => [] }
          });

          pasteHtmlIntoEmpty("abc" + openItemHtml + "def", "abcOpen Itemdef");
          const chip3 = p.querySelector(".inline-skill");
          const firstText3 = (p.querySelector("p") || p).firstChild;
          const snapSkill = document.createRange();
          snapSkill.selectNode(chip3);
          const driftedSel = document.createRange();
          driftedSel.setStart(firstText3, 0);
          driftedSel.setEnd(firstText3, 3);
          sel.removeAllRanges();
          sel.addRange(driftedSel);
          await p.handleContextMenuCut({ snapshot: { range: snapSkill } });
          const afterSnapshotCut = {
            chips: p.querySelectorAll(".inline-skill").length,
            value: p.value
          };

          pasteHtmlIntoEmpty("abc" + openItemHtml + "def", "abcOpen Itemdef");
          const chip4 = p.querySelector(".inline-skill");
          const firstText4 = (p.querySelector("p") || p).firstChild;
          const collapsedSnap = document.createRange();
          collapsedSnap.setStart(firstText4, 0);
          collapsedSnap.collapse(true);
          const liveSkillSel = document.createRange();
          liveSkillSel.selectNode(chip4);
          sel.removeAllRanges();
          sel.addRange(liveSkillSel);
          await p.handleContextMenuCut({ snapshot: { range: collapsedSnap } });
          const afterCollapsedFallbackCut = {
            chips: p.querySelectorAll(".inline-skill").length,
            value: p.value
          };

          Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClip });
          window.ClipboardItem = origClipboardItem;
          return { afterHalfCrossCut, afterSecondHalfCut, afterSnapshotCut, afterCollapsedFallbackCut };
        })()`);
          assert.deepEqual(r5BrowserChecks.afterHalfCrossCut.chips, ["open-item"], "跨半选芯片 1 + 完整芯片 2 剪切时必须保留未完整选中的芯片 1");
          assert.ok(r5BrowserChecks.afterHalfCrossCut.clipHtml.includes('data-skill-name="create-readme"'), "剪贴板应保留完整选中的芯片 2");
          assert.equal(r5BrowserChecks.afterHalfCrossCut.clipHtml.includes('data-skill-name="open-item"'), false, "剪贴板不应伪造半选的芯片 1");
          assert.deepEqual(r5BrowserChecks.afterSecondHalfCut.chips, ["open-item"], "双击芯片后半词剪切不得静默删除整枚芯片");
          assert.equal(r5BrowserChecks.afterSnapshotCut.chips, 0, "handleContextMenuCut 须按 snapshot.range 精确删除选中的芯片");
          assert.equal(r5BrowserChecks.afterSnapshotCut.value, "abcdef", "handleContextMenuCut 不得受漂移的 window.getSelection 影响误删 abc");
          assert.equal(r5BrowserChecks.afterCollapsedFallbackCut.chips, 0, "snapshot.range 折叠时 handleContextMenuCut 须完整回退活选区并同源删除芯片");
          assert.equal(r5BrowserChecks.afterCollapsedFallbackCut.value, "abcdef");

          // 恢复两枚芯片 [Create Readme] [Open Item] 供下方跨芯片测试使用
          await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.focus();
          const sel = window.getSelection();
          const r = document.createRange();
          r.selectNodeContents(p);
          sel.removeAllRanges();
          sel.addRange(r);
          const html = '<span class="inline-skill" data-elves-skill="1" data-skill-name="create-readme" data-skill-path="/workspace/demo/.codex/skills/create-readme/SKILL.md" data-skill-display-name="Create Readme">Create Readme</span> '
            + '<span class="inline-skill" data-elves-skill="1" data-skill-name="open-item" data-skill-path="/workspace/demo/.codex/skills/open-item/SKILL.md" data-skill-display-name="Open Item">Open Item</span> ';
          const evt = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(evt, "clipboardData", { value: { getData: k => k === "text/html" ? html : "Create Readme Open Item ", items: [], files: [] } });
          p.dispatchEvent(evt);
        })()`);
          mock.state.onWorkspaceFile = null;

          // 跨内联标签边界防护：标签前插入 `/old `，光标移回最后一个标签后输入 `item`，菜单不得跨芯片触发
          await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.focus();
          const tokens = [...p.querySelectorAll(".inline-skill")];
          const sel = window.getSelection();
          const beforeFirst = document.createRange();
          beforeFirst.setStartBefore(tokens[0]);
          beforeFirst.collapse(true);
          sel.removeAllRanges();
          sel.addRange(beforeFirst);
          p.setRangeText("/old ", 0, 0, "end");
        })()`);
          await waitFor(`(() => {
          const p = document.getElementById("prompt");
          if (document.activeElement !== p) p.focus();
          const afterTokens = [...p.querySelectorAll(".inline-skill")];
          const lastToken = afterTokens[afterTokens.length - 1];
          if (!lastToken?.parentNode) return false;
          const sel = window.getSelection();
          if (sel?.rangeCount && sel.isCollapsed && sel.getRangeAt(0).comparePoint(lastToken, 0) === -1 && p.selectionStart >= 6) {
            return true;
          }
          const range = document.createRange();
          range.setStartAfter(lastToken);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
          return false;
        })()`);
          await insertChars("item");
          await waitFor(`(document.getElementById("prompt")?.value || "").includes("item")`);
          await waitTwoFrames(cdp);
          assert.equal(await cdp.eval(`document.getElementById("skill-menu")?.hidden === true`), true, "不得跨内联 Skill 标签匹配芯片前的 /old");
          await insertChars(" /alpha");
          const afterTokenLabels = await waitFor(`(() => {
          const menu = document.getElementById("skill-menu");
          if (!menu || menu.hidden) return null;
          const items = [...menu.querySelectorAll(".skill-options .skill-option strong")].map(n => n.textContent);
          return items.includes("Alpha Helper") ? items : null;
        })()`);
          assert.equal(afterTokenLabels[0], "Alpha Helper");

          // Esc 抑制 + 同起点追加不复弹 + ArrowLeft 路过不闪弹 + 退格精确临界阈值恢复
          await setPromptAndInput("/open");
          await waitFor(`document.getElementById("skill-menu")?.hidden === false`);
          await pressKey("Escape", "Escape", 27);
          await waitFor(`document.getElementById("skill-menu")?.hidden === true`);
          const escapedRefocus = await refocusPromptWithoutEditing();
          assert.equal(escapedRefocus.value, "/open");
          assert.equal(escapedRefocus.hidden, true, "Esc 主动收起后恢复焦点不得解除同一起点的抑制");
          assert.equal(escapedRefocus.expanded, "false");
          await insertChars(" item");
          await waitFor(`document.getElementById("prompt")?.value === "/open item"`);
          await waitTwoFrames(cdp);
          assert.equal(await cdp.eval(`document.getElementById("skill-menu")?.hidden === true`), true, "Esc 后继续输入 ` item` 应保持收起");
          // ArrowLeft 移到 `/ope|n item`（未修改原文）不得沿途闪弹
          for (let i = 0; i < 6; i++) await pressKey("ArrowLeft", "ArrowLeft", 37);
          await waitFor(`document.getElementById("prompt")?.selectionStart === 4`);
          await waitTwoFrames(cdp);
          assert.equal(await cdp.eval(`document.getElementById("skill-menu")?.hidden === true`), true, "Esc 后按 ArrowLeft 路过 /ope|n 不得闪弹");
          for (let i = 0; i < 6; i++) await pressKey("ArrowRight", "ArrowRight", 39);
          // 退格 5 格回到 `/open`（长度仍 >= dismissedRaw `"open"`）必须继续保持抑制
          for (let i = 0; i < 5; i++) await pressKey("Backspace", "Backspace", 8);
          await waitFor(`document.getElementById("prompt")?.value === "/open"`);
          await waitTwoFrames(cdp);
          assert.equal(
            await cdp.eval(`document.getElementById("prompt")?.value === "/open" && document.getElementById("skill-menu")?.hidden === true`),
            true,
            "退格回到 /open 边界时仍须保持 Esc 抑制",
          );
          // 再退 1 格删短为 `/ope`，自动恢复弹出
          await pressKey("Backspace", "Backspace", 8);
          await waitFor(`document.getElementById("prompt")?.value === "/ope" && document.getElementById("skill-menu")?.hidden === false`);
          await pressKey("Escape", "Escape", 27);
          await waitFor(`document.getElementById("skill-menu")?.hidden === true`);

          // P1-1 真实浏览器验收：非空白正文紧接内联 Skill 标签后起 `/alpha`，按 Esc 后继续输入须保持抑制不复弹
          // 先选中插入 Open Item 标签，形成 `请用 [Open Item]`
          await setPromptAndInput("请用 /open item");
          await waitFor(`document.getElementById("skill-menu")?.hidden === false`);
          await pressKey("Enter", "Enter", 13);
          await waitFor(`document.querySelectorAll("#prompt .inline-skill").length === 1 && document.getElementById("skill-menu")?.hidden === true`);
          // 删掉 `请用` 与标签之间的空格形成 `请用[Open Item]`，并在标签紧右侧输入 `/alpha`
          await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          const chip = p.querySelector(".inline-skill");
          if (chip?.previousSibling?.nodeType === Node.TEXT_NODE) chip.previousSibling.data = "请用";
        })()`);
          await waitFor(`(() => {
          const p = document.getElementById("prompt");
          if (document.activeElement !== p) p.focus();
          const chip = p.querySelector(".inline-skill");
          if (!chip?.parentNode) return false;
          const sel = window.getSelection();
          if (sel?.rangeCount && sel.isCollapsed && sel.getRangeAt(0).comparePoint(chip, 0) === -1 && p.selectionStart === 2) {
            return true;
          }
          const range = document.createRange();
          range.setStartAfter(chip);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
          return false;
        })()`);
          await insertChars("/alpha");
          await waitFor(
            `document.getElementById("skill-menu")?.hidden === false && document.querySelector("#skill-menu .skill-options .skill-option strong")?.textContent === "Alpha Helper"`,
          );
          await pressKey("Escape", "Escape", 27);
          await waitFor(`document.getElementById("skill-menu")?.hidden === true`);
          await insertChars(" helper");
          await waitFor(`(document.getElementById("prompt")?.value || "").includes("/alpha helper")`);
          await waitTwoFrames(cdp);
          assert.equal(
            await cdp.eval(`document.getElementById("skill-menu")?.hidden === true`),
            true,
            "非空白正文紧接内联标签后起 /alpha 按 Esc 继续追加时必须保持抑制",
          );

          // P1-3 真实浏览器验收：`/open /open` Esc 第一条后退格为 `/ope /open`，第一条恢复且第二条不被误抑制
          await setPromptAndInput("/open /open");
          await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.focus();
          const textNode = (p.querySelector("p") || p).firstChild;
          const sel = window.getSelection();
          const range = document.createRange();
          range.setStart(textNode, 5);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
        })()`);
          await waitFor(`document.getElementById("skill-menu")?.hidden === false`);
          await pressKey("Escape", "Escape", 27);
          await waitFor(`document.getElementById("skill-menu")?.hidden === true`);
          await pressKey("Backspace", "Backspace", 8);
          await waitFor(`document.getElementById("prompt")?.value === "/ope /open" && document.getElementById("skill-menu")?.hidden === false`);
          await pressKey("End", "End", 35);
          await waitFor(
            `document.getElementById("skill-menu")?.hidden === false && document.querySelector("#skill-menu .skill-options .skill-option strong")?.textContent === "Open Item"`,
          );
          await pressKey("Escape", "Escape", 27);
          await waitFor(`document.getElementById("skill-menu")?.hidden === true`);

          // 2) Claude 主会话：统一对齐 Codex App 无底框行内 Skill 原子标签 + 后方续写与新 `/` 触发 + 整块退格删除 + 气泡 .message-skill 渲染 + 同后端/跨后端粘贴隔离
          await cdp.clickSelector(`#sidebar-content .thread-row[data-thread-id="${claudeThreadId}"] .thread-link`);
          await waitFor(`document.querySelector("main.conversation")?.dataset.threadId === "${claudeThreadId}"`);
          await cdp.eval(`(() => { const p = document.getElementById("prompt"); p.focus(); })()`);
          await typeKeys("/open item");
          await waitFor(`(() => {
          const menu = document.getElementById("skill-menu");
          return menu && !menu.hidden && menu.querySelector(".skill-options .skill-option strong")?.textContent === "Open Item";
        })()`);
          await pressKey("Enter", "Enter", 13);
          await waitFor(
            `document.getElementById("prompt")?.value === " " && document.querySelectorAll("#prompt .inline-skill").length === 1 && document.getElementById("skill-menu")?.hidden === true`,
          );
          const claudeChipMeta = await cdp.eval(`(() => {
          const chip = document.querySelector("#prompt .inline-skill");
          return chip ? {
            name: chip.dataset.skillName,
            path: chip.dataset.skillPath,
            backend: chip.dataset.skillBackend,
            openable: chip.dataset.skillOpenable || null,
            unresolved: chip.dataset.skillUnresolved || null,
            label: chip.querySelector(".inline-skill-name")?.textContent || ""
          } : null;
        })()`);
          assert.deepEqual(
            claudeChipMeta,
            {
              name: "open-item",
              path: "claude-skill:open-item",
              backend: "claude",
              openable: null,
              unresolved: null,
              label: "Open Item",
            },
            "Claude 选中 Skill 后应渲染为同款无底框原子标签且不误标为可打开本地文件或失效态",
          );
          const committedRefocus = await refocusPromptWithoutEditing();
          assert.equal(committedRefocus.value, " ");
          assert.equal(committedRefocus.hidden, true, "Claude 已插入 Skill 标签恢复焦点后不得复弹");
          assert.equal(committedRefocus.expanded, "false");
          await waitTwoFrames(cdp);
          assert.equal(
            await cdp.eval(`document.getElementById("skill-menu")?.hidden === true`),
            true,
            "Claude 插入 Skill 标签后 selectionchange 不得令菜单复弹",
          );
          await insertChars("123");
          await waitFor(`(document.getElementById("prompt")?.value || "").includes("123")`);
          await waitTwoFrames(cdp);
          assert.equal(await cdp.eval(`document.getElementById("skill-menu")?.hidden === true`), true, "Claude 在 Skill 标签后继续输入参数不得复弹");
          // 光标移至开头补写 `"请帮我 "`，再回到末尾继续输参数与另起 `/createReadme`
          await pressKey("Home", "Home", 36);
          await insertChars("请帮我 ");
          await pressKey("End", "End", 35);
          await insertChars("4");
          await waitFor(`document.getElementById("prompt")?.value === "请帮我  1234"`);
          await waitTwoFrames(cdp);
          assert.equal(
            await cdp.eval(
              `document.getElementById("prompt")?.value === "请帮我  1234" && document.querySelectorAll("#prompt .inline-skill").length === 1 && document.getElementById("skill-menu")?.hidden === true`,
            ),
            true,
            "前文补字后 Skill 原子标签与续写正文应保持完整且不复弹",
          );
          await insertChars(" /createReadme");
          const claudeSecondLabels = await waitFor(`(() => {
          const menu = document.getElementById("skill-menu");
          if (!menu || menu.hidden) return null;
          const items = [...menu.querySelectorAll(".skill-options .skill-option strong")].map(n => n.textContent);
          return items.length ? items : null;
        })()`);
          assert.deepEqual(claudeSecondLabels, ["Create Readme"], "Claude 同一输入框后方另起 /createReadme 应正常触发且已选中的 Open Item 自动去重隐藏");
          await pressKey("Enter", "Enter", 13);
          await waitFor(`document.querySelectorAll("#prompt .inline-skill").length === 2 && document.getElementById("skill-menu")?.hidden === true`);
          // 连续 2 次 Backspace：先删尾空格，再整块删除第二枚原子 Skill 标签
          await pressKey("Backspace", "Backspace", 8);
          await pressKey("Backspace", "Backspace", 8);
          await waitFor(`document.querySelectorAll("#prompt .inline-skill").length === 1`);

          // 同后端剪贴板粘贴验收：向 Claude 编辑区粘贴 Claude Skill HTML 应无损还原为 .inline-skill 原子标签
          const claudeSameBackendPaste = await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.value = "";
          p.focus();
          const sel = window.getSelection();
          const r = document.createRange();
          r.selectNodeContents(p);
          r.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r);
          const evt = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(evt, "clipboardData", {
            value: {
              getData: k => k === "text/html"
                ? '<span class="inline-skill" data-elves-skill="1" data-skill-name="open-item" data-skill-path="claude-skill:open-item" data-skill-display-name="Open Item">Open Item</span> 帮我分析'
                : '/open-item 帮我分析',
              items: [], files: []
            }
          });
          p.dispatchEvent(evt);
          const chip = p.querySelector(".inline-skill");
          return { text: p.value, chipCount: p.querySelectorAll(".inline-skill").length, path: chip?.dataset.skillPath || "" };
        })()`);
          assert.equal(claudeSameBackendPaste.chipCount, 1, "Claude 同后端粘贴 Skill HTML 应无损还原为 .inline-skill 标签");
          assert.equal(claudeSameBackendPaste.path, "claude-skill:open-item");
          assert.equal(claudeSameBackendPaste.text, " 帮我分析");

          // Claude 用户消息气泡渲染验收：匹配目录内 /open-item 渲染为 .message-skill，不误伤普通路径 /usr/local/bin
          mock.pushEvent({
            method: "item/completed",
            params: {
              threadId: claudeThreadId,
              turnId: "turn-claude-skill-bubble",
              item: {
                id: "item-claude-skill-bubble",
                type: "userMessage",
                status: "completed",
                content: [{ type: "text", text: "/open-item 检查 /usr/local/bin 配置" }],
              },
            },
          });
          const claudeBubbleCheck = await waitFor(`(() => {
          const skills = [...document.querySelectorAll("#messages .user-bubble .message-skill")];
          if (!skills.length) return null;
          const bubble = skills[0].closest(".user-bubble");
          return {
            count: skills.length,
            name: skills[0].dataset.skillName,
            path: skills[0].dataset.skillPath,
            text: bubble?.textContent || ""
          };
        })()`);
          assert.equal(claudeBubbleCheck.count, 1, "Claude 用户气泡仅应把权威目录内 /open-item 渲染为 .message-skill");
          assert.equal(claudeBubbleCheck.name, "open-item");
          assert.equal(claudeBubbleCheck.path, "claude-skill:open-item");
          assert.ok(claudeBubbleCheck.text.includes("/usr/local/bin"), "普通路径 /usr/local/bin 必须保留原样不被误渲染为 Skill 标签");

          // 实例边界验收：向 Claude 编辑区粘贴 Codex HTML Skill 标签不得生成任何 .inline-skill 芯片，仅保留纯文本
          const claudePasteRes = await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.value = "";
          p.focus();
          const sel = window.getSelection();
          const r = document.createRange();
          r.selectNodeContents(p);
          r.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r);
          const evt = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(evt, "clipboardData", {
            value: {
              getData: k => k === "text/html"
                ? '<span class="inline-skill" data-skill-name="open-item" data-skill-path="/workspace/skills/open-item/SKILL.md" data-skill-display-name="Open Item">Open Item</span> 帮我分析'
                : 'Open Item 帮我分析',
              items: [], files: []
            }
          });
          p.dispatchEvent(evt);
          return { text: p.value, chipCount: p.querySelectorAll(".inline-skill").length };
        })()`);
          assert.equal(claudePasteRes.chipCount, 0, "Claude 实例粘贴 Codex Skill HTML 绝不得生成 .inline-skill 标签");
          assert.equal(claudePasteRes.text, "Open Item 帮我分析");

          // P0-1 真浏览器回归：向 Claude 编辑区拖拽（drop）Codex Skill HTML 同样绝不得生成 .inline-skill 芯片
          const claudeDropRes = await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.value = "";
          p.focus();
          const dt = new DataTransfer();
          dt.setData("text/html", '<span class="inline-skill" data-elves-skill="1" data-skill-name="open-item" data-skill-path="/workspace/demo/.codex/skills/open-item/SKILL.md" data-skill-display-name="Open Item">Open Item</span> 拖拽测试');
          dt.setData("text/plain", "Open Item 拖拽测试");
          const rect = p.getBoundingClientRect();
          const dropEvt = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.left + 8, clientY: rect.top + 8 });
          p.dispatchEvent(dropEvt);
          return { text: p.value, chipCount: p.querySelectorAll(".inline-skill").length };
        })()`);
          assert.equal(claudeDropRes.chipCount, 0, "P0-1：向 Claude 编辑区拖拽 Codex Skill HTML 绝不得生成 .inline-skill 芯片");
          assert.ok(claudeDropRes.text.includes("拖拽测试"), `P0-1：拖拽后正文文本应保留，实测：${claudeDropRes.text}`);

          // 切回 Codex 会话验证 P1-3（替换粘贴后折叠光标 + selectAllContent）、P1-5（/goal 占位在 trailingBreak 前且单步 Ctrl+Z 撤销）、P2-4（Ctrl+Shift+V 纯文本粘贴）
          await cdp.clickSelector('#sidebar-content .thread-row[data-thread-id="thread-parent-1"] .thread-link');
          await waitFor(`document.querySelector("main.conversation")?.dataset.threadId === "thread-parent-1"`);
          await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.value = "hello";
          p.focus();
          p.selectAllContent();
          const evt = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(evt, "clipboardData", {
            value: {
              getData: k => k === "text/html"
                ? '<span class="inline-skill" data-elves-skill="1" data-skill-name="open-item" data-skill-path="/workspace/demo/.codex/skills/open-item/SKILL.md" data-skill-display-name="Open Item">Open Item</span>'
                : 'Open Item',
              items: [], files: []
            }
          });
          p.dispatchEvent(evt);
        })()`);
          await insertChars("!");
          const afterReplacePaste = await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          return { chips: p.querySelectorAll(".inline-skill").length, text: p.value };
        })()`);
          assert.equal(afterReplacePaste.chips, 1, "P1-3：替换选区粘贴 Skill 后光标必须折叠，继续输入不得覆写删除刚粘贴的 Skill");
          assert.equal(afterReplacePaste.text, "!");

          // P2-4：Ctrl+Shift+V 纯文本粘贴模式粘贴 [$create-readme](...SKILL.md) 保留原始 Markdown 字面量
          const shiftPasteRes = await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.value = "";
          p.focus();
          p.dispatchEvent(new KeyboardEvent("keydown", { key: "V", code: "KeyV", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
          const evt = new Event("paste", { bubbles: true, cancelable: true });
          const md = "[$create-readme](/workspace/demo/.codex/skills/create-readme/SKILL.md)";
          Object.defineProperty(evt, "clipboardData", {
            value: { getData: k => k === "text/plain" ? md : "", items: [], files: [] }
          });
          p.dispatchEvent(evt);
          return { chips: p.querySelectorAll(".inline-skill").length, text: p.value };
        })()`);
          assert.equal(shiftPasteRes.chips, 0, "P2-4：Ctrl+Shift+V 纯文本粘贴模式不得将 Markdown Skill 转成芯片");
          assert.equal(shiftPasteRes.text, "[$create-readme](/workspace/demo/.codex/skills/create-readme/SKILL.md)");

          // P1-5 & P2-4：/goal 占位 widget 位于 <br class="ProseMirror-trailingBreak"> 之前（保持在第一行），且单次 Ctrl+Z 一步恢复 /goal
          await setPromptAndInput("/goal");
          await waitFor(`document.getElementById("skill-menu")?.hidden === false`);
          await pressKey("Enter", "Enter", 13);
          const goalLayout = await waitFor(`(() => {
          const p = document.getElementById("prompt");
          const badge = p?.querySelector(".inline-goal");
          const ph = p?.querySelector(".prompt-inline-placeholder");
          if (!badge || !ph) return null;
          const firstP = p.querySelector("p");
          const children = [...(firstP?.childNodes || [])];
          const phIdx = children.indexOf(ph);
          const brIdx = children.findIndex(n => n.nodeType === 1 && n.tagName === "BR");
          return { phIdx, brIdx, sameLine: brIdx < 0 || phIdx < brIdx };
        })()`);
          assert.equal(goalLayout.sameLine, true, "P1-5：目标模式占位 widget 必须位于 ProseMirror trailingBreak 之前，保持在首行同行显示");
          // 新 P0-1 真浏览器回归：目标模式下全选复制（纯文本及含 Skill）不得触发 ProseMirror RangeError，且剪贴板 HTML 不含“目标”文案
          const goalCopyCheck = await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.focus();
          // 1) 仅含 goalBadge + 普通文字全选复制
          p.setRangeText("目标检查", 0, 0, "end");
          p.selectAllContent();
          const plainCopyData = {};
          const plainCopyEvt = new Event("copy", { bubbles: true, cancelable: true });
          Object.defineProperty(plainCopyEvt, "clipboardData", {
            value: { clearData: () => {}, setData: (k, v) => { plainCopyData[k] = v; } }
          });
          p.dispatchEvent(plainCopyEvt);
          // 2) 目标模式 + Skill 全选复制
          const sel = window.getSelection();
          const endR = document.createRange();
          endR.selectNodeContents(p);
          endR.collapse(false);
          sel.removeAllRanges();
          sel.addRange(endR);
          const pasteSkillEvt = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(pasteSkillEvt, "clipboardData", {
            value: {
              getData: k => k === "text/html"
                ? ' <span class="inline-skill" data-elves-skill="1" data-skill-name="open-item" data-skill-path="/workspace/demo/.codex/skills/open-item/SKILL.md" data-skill-display-name="Open Item">Open Item</span>'
                : ' Open Item',
              items: [], files: []
            }
          });
          p.dispatchEvent(pasteSkillEvt);
          p.selectAllContent();
          const richCopyData = {};
          const richCopyEvt = new Event("copy", { bubbles: true, cancelable: true });
          Object.defineProperty(richCopyEvt, "clipboardData", {
            value: { clearData: () => {}, setData: (k, v) => { richCopyData[k] = v; } }
          });
          p.dispatchEvent(richCopyEvt);
          return { plainCopyData, richCopyData };
        })()`);
          assert.equal(Boolean(goalCopyCheck.plainCopyData["text/html"]?.includes("inline-goal")), false, "目标模式全选复制 HTML 不得包含 goalBadge");
          assert.equal(Boolean(goalCopyCheck.plainCopyData["text/html"]?.includes("目标模式")), false, "目标模式全选复制 HTML 不得带入目标文案");
          assert.equal(goalCopyCheck.plainCopyData["text/plain"], "目标检查");
          assert.ok(goalCopyCheck.richCopyData["text/html"]?.includes('data-skill-name="open-item"'), "目标模式 + Skill 全选复制应保留 Skill HTML");
          assert.equal(Boolean(goalCopyCheck.richCopyData["text/html"]?.includes("inline-goal")), false, "目标模式 + Skill 全选复制 HTML 须剥离 goalBadge");

          // 重测单步 /goal 撤销：重新激活 /goal 后按一次 Ctrl+Z 一步恢复原 /goal 文本
          await setPromptAndInput("/goal");
          await waitFor(`document.getElementById("skill-menu")?.hidden === false`);
          await pressKey("Enter", "Enter", 13);
          await waitFor(`!!document.querySelector("#prompt .inline-goal")`);
          await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          p.focus();
          p.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true }));
        })()`);
          const afterGoalUndo = await waitFor(`(() => {
          const p = document.getElementById("prompt");
          return p && !p.querySelector(".inline-goal") ? p.value : null;
        })()`);
          assert.equal(afterGoalUndo, "/goal", "P2-4：Slash 激活 /goal 后按一次 Ctrl+Z 须单步恢复原 /goal 文本");

          // 真实浏览器回归：空编辑区先获焦后，经左下角「+」按钮点击「目标」，焦点与真实 DOM 光标必须落在目标标签之后（与 /goal 一致）
          await setPromptAndInput("");
          await cdp.clickSelector("#prompt");
          await waitFor(`document.activeElement?.id === "prompt"`);
          await cdp.clickSelector("#composer-add");
          await waitFor(`!!document.querySelector('#active-popup button[data-value="goal"]')`);
          await cdp.clickSelector('#active-popup button[data-value="goal"]');
          await waitFor(`!!document.querySelector("#prompt .inline-goal")`);
          // 等待 120ms 菜单淡出并彻底移除 DOM，确保弹层回收不会干扰编辑器焦点或光标位置
          await waitFor(`document.querySelectorAll(".ui-popup").length === 0`);
          const plusGoalCaret = await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          const firstP = p?.querySelector("p");
          const badge = firstP?.querySelector(".inline-goal");
          const ph = firstP?.querySelector(".prompt-inline-placeholder");
          const children = [...(firstP?.childNodes || [])];
          const badgeIdx = badge ? children.indexOf(badge) : -1;
          const phIdx = ph ? children.indexOf(ph) : -1;
          const sel = window.getSelection();
          return {
            focused: document.activeElement === p,
            badgeIdx,
            phIdx,
            rangeCount: sel?.rangeCount ?? 0,
            anchorInFirstP: sel?.anchorNode === firstP,
            focusInFirstP: sel?.focusNode === firstP,
            anchorOffset: sel?.anchorOffset ?? -1,
            focusOffset: sel?.focusOffset ?? -1,
          };
        })()`);
          assert.equal(plusGoalCaret.focused, true, "经左下角「+」点击「目标」后焦点须回到编辑区");
          assert.ok(plusGoalCaret.badgeIdx >= 0, "编辑区应已渲染 .inline-goal 标签");
          assert.equal(plusGoalCaret.anchorInFirstP && plusGoalCaret.focusInFirstP, true, `光标应位于首段内，实际 ${JSON.stringify(plusGoalCaret)}`);
          assert.equal(
            plusGoalCaret.anchorOffset,
            plusGoalCaret.badgeIdx + 1,
            `光标起点必须紧随「目标」标签之后而非滞留在标签前，实际 ${JSON.stringify(plusGoalCaret)}`,
          );
          assert.equal(plusGoalCaret.focusOffset, plusGoalCaret.badgeIdx + 1, `光标终点必须紧随「目标」标签之后，实际 ${JSON.stringify(plusGoalCaret)}`);
          if (plusGoalCaret.phIdx >= 0) {
            assert.ok(plusGoalCaret.anchorOffset <= plusGoalCaret.phIdx, "光标不得越过目标占位提示之后");
          }
          await insertChars("目标续写");
          await waitFor(`document.getElementById("prompt")?.value === "目标续写"`);
          const afterPlusGoalType = await cdp.eval(`(() => {
          const p = document.getElementById("prompt");
          const firstP = p?.querySelector("p");
          const children = [...(firstP?.childNodes || [])];
          const badgeIdx = children.findIndex(n => n.nodeType === 1 && n.classList?.contains("inline-goal"));
          const textIdx = children.findIndex(n => n.nodeType === 3 && n.data === "目标续写");
          return { badgeIdx, textIdx, value: p?.value || "" };
        })()`);
          assert.ok(
            afterPlusGoalType.badgeIdx >= 0 && afterPlusGoalType.textIdx > afterPlusGoalType.badgeIdx,
            `直接输入的文本须落在「目标」标签之后，实际 ${JSON.stringify(afterPlusGoalType)}`,
          );
          // 清理目标模式与正文，避免影响后续 IME 测试
          await cdp.clickSelector("#composer-add");
          await waitFor(`!!document.querySelector('#active-popup button[data-value="goal"]')`);
          await cdp.clickSelector('#active-popup button[data-value="goal"]');
          await waitFor(`!document.querySelector("#prompt .inline-goal")`);
          await setPromptAndInput("");

          // UI-006 手机补充：中文输入法的字母仍在组合中时，也须实时显示 /fai 候选。
          const sendsBeforeIme = mock.apiLog.filter(item => item.path === "/api/action/send").length;
          for (const width of [1280, 390]) {
            await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 844, deviceScaleFactor: 1, mobile: width < 600 });
            await setPromptAndInput("/");
            for (const text of ["f", "fa", "fai"]) {
              await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
            }
            const composingMenu = await waitFor(`(() => {
            const p = document.getElementById("prompt"), m = document.getElementById("skill-menu");
            if (!p || !m || p.value !== "/fai" || p.editHistory.composing !== true || m.hidden) return null;
            const items = [...m.querySelectorAll(".skill-option strong")].map(n => n.textContent);
            return items.includes("Fai Ops") ? { value: p.value, composing: p.editHistory.composing, hidden: m.hidden, items } : null;
          })()`);
            assert.equal(composingMenu.hidden, false, `${width}px：组合中的 /fai 必须显示菜单，实际 ${JSON.stringify(composingMenu)}`);
            assert.ok(composingMenu.items.includes("Fai Ops"));
            const keysDuringComposition = await cdp.eval(`(() => {
            const p = document.getElementById("prompt");
            return ["Enter", "Tab", "ArrowDown", "Escape"].map(key => {
              const event = new KeyboardEvent("keydown", { key, isComposing: true, bubbles: true, cancelable: true });
              p.dispatchEvent(event);
              return { key, prevented: event.defaultPrevented, chips: p.querySelectorAll(".inline-skill").length, value: p.value };
            });
          })()`);
            for (const result of keysDuringComposition) {
              assert.equal(result.prevented, false, `${width}px：${result.key} 应交给输入法`);
              assert.equal(result.chips, 0, "组合确认键不得提前插入 Skill");
              assert.equal(result.value, "/fai");
            }
            await cdp.send("Input.insertText", { text: "fai" });
            await waitFor(`!document.getElementById("prompt")?.editHistory.composing
            && document.getElementById("prompt")?.value === "/fai"
            && document.getElementById("skill-menu")?.hidden === false`);
            await cdp.clickSelector("#skill-menu .skill-options .skill-option");
            await waitFor(`document.querySelector('#prompt .inline-skill[data-skill-name="fai-ops"]')
            && document.getElementById("skill-menu")?.hidden === true`);
            // 尚未提交时直接点候选：浏览器先完成输入法提交，再插入标签，不与组合文本相互覆盖。
            await setPromptAndInput("/");
            await cdp.send("Input.imeSetComposition", { text: "fai", selectionStart: 3, selectionEnd: 3 });
            await waitFor(`document.getElementById("prompt")?.editHistory.composing
            && document.getElementById("skill-menu")?.hidden === false
            && document.querySelector("#skill-menu .skill-option strong")?.textContent === "Fai Ops"`);
            if (width < 600) {
              await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
              const point = await cdp.eval(`(() => {
              const r = document.querySelector("#skill-menu .skill-options .skill-option").getBoundingClientRect();
              return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            })()`);
              await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...point, id: 1 }] });
              await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
            } else {
              await cdp.clickSelector("#skill-menu .skill-options .skill-option");
            }
            await waitFor(`!document.getElementById("prompt")?.editHistory.composing
            && document.querySelector('#prompt .inline-skill[data-skill-name="fai-ops"]')
            && document.getElementById("skill-menu")?.hidden === true`);
            await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
            await typeKeys("ok");
            assert.equal(await cdp.eval(`document.getElementById("prompt").value`), " ok", "组合期间点选后继续输入不能覆盖标签或遗留组合字母");

            await setPromptAndInput("/");
            await cdp.send("Input.imeSetComposition", { text: "fai", selectionStart: 3, selectionEnd: 3 });
            await waitFor(`document.getElementById("prompt")?.value === "/fai" && document.getElementById("skill-menu")?.hidden === false`);
            await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
            await waitFor(`document.getElementById("prompt")?.value === "/" && !document.getElementById("prompt")?.editHistory.composing`);
            assert.equal(await cdp.eval(`document.querySelectorAll("#prompt .inline-skill").length`), 0, "取消输入法组合只撤回临时字母，不能插入 Skill");

            // 临时组合替换不能清掉用户的 Esc 抑制；最终确认回原查询时仍应保持收起。
            await setPromptAndInput("/fai");
            await waitFor(`document.getElementById("skill-menu")?.hidden === false`);
            await pressKey("Escape", "Escape", 27);
            await cdp.send("Input.imeSetComposition", {
              text: "open",
              selectionStart: 4,
              selectionEnd: 4,
              replacementStart: 1,
              replacementEnd: 4,
            });
            await waitFor(`document.getElementById("prompt")?.value === "/open" && document.getElementById("prompt")?.editHistory.composing`);
            await cdp.send("Input.insertText", { text: "fai" });
            await waitFor(`document.getElementById("prompt")?.value === "/fai" && !document.getElementById("prompt")?.editHistory.composing
            && document.getElementById("skill-menu")?.hidden === true`);
            assert.equal(await cdp.eval(`document.getElementById("skill-menu").hidden`), true, "组合中的临时查询不能清掉原查询的 Esc 抑制");
          }
          await setPromptAndInput("/");
          await cdp.send("Input.imeSetComposition", { text: "fai", selectionStart: 3, selectionEnd: 3 });
          await waitFor(`document.getElementById("skill-menu")?.hidden === false
          && document.querySelector("#skill-menu .skill-option strong")?.textContent === "Fai Ops"`);
          await cdp.eval(`(() => {
          document.querySelector("#skill-menu .skill-options .skill-option").click();
          document.getElementById("prompt").value = "切换后的草稿";
        })()`);
          await new Promise(resolve => setTimeout(resolve, 150));
          assert.equal(await cdp.eval(`document.getElementById("prompt").value`), "切换后的草稿");
          assert.equal(await cdp.eval(`document.querySelectorAll("#prompt .inline-skill").length`), 0, "输入法结束回调不能把旧候选插入已改变的草稿");
          assert.equal(mock.apiLog.filter(item => item.path === "/api/action/send").length, sendsBeforeIme, "IME 确认和候选点选均不得发送消息");

          assert.equal(cdp.exceptions.length, 0, `UI-006 真实浏览器验收不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
        } finally {
          await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
          mock.state.onWorkspaceFile = null;
          mock.state.onReadSkills = null;
          mock.state.claudeSessionsEnabled = false;
          mock.state.extraInstances = [];
          mock.state.extraRecentThreads = [];
          mock.state.threads.delete(claudeThreadId);
        }
      });

      await t.test("真实浏览器验收（UI-004）：同实例同模型在会话输入区、新建定时任务下拉框与任务卡片摘要一致显示中文与 Max/Ultra", async () => {
        cdp.exceptions.length = 0;
        const now = Date.now();
        const sharedEfforts = [
          { reasoningEffort: "minimal", label: "Minimal" },
          { reasoningEffort: "low", label: "Low" },
          { reasoningEffort: "medium", label: "Medium" },
          { reasoningEffort: "high", label: "High" },
          { reasoningEffort: "xhigh", label: "Xhigh" },
          { reasoningEffort: "max", label: "Max" },
          { reasoningEffort: "ultra", label: "Ultra" },
        ];
        mock.state.desktopTransport = true;
        mock.state.onReadModels = () => ({
          status: 200,
          body: {
            ok: true,
            ultraReasoningEnabled: true,
            defaultModel: "kimi-k3.1-pro",
            defaultReasoningEffort: "medium",
            data: [
              {
                id: "kimi-k3.1-pro",
                model: "kimi-k3.1-pro",
                displayName: "Kimi K3.1 Pro",
                supportedReasoningEfforts: sharedEfforts,
              },
            ],
          },
        });
        mock.state.onReadScheduledTasks = () => ({
          status: 200,
          body: {
            ok: true,
            tasks: [
              {
                id: "ui004-task-1",
                name: "定时中文摘要验收",
                prompt: "验证卡片思考深度显示中文",
                backend: "codex",
                instanceId: "codex:local",
                model: "kimi-k3.1-pro",
                reasoningEffort: "xhigh",
                schedule: { kind: "cron", cron: "0 9 * * *", timezone: "Asia/Shanghai" },
                enabled: true,
                status: "active",
                nextRunAtMs: now + 3600_000,
                recentRuns: [],
              },
              {
                id: "ui004-task-2",
                name: "定时最低档摘要验收",
                prompt: "验证 minimal 显示最低",
                backend: "codex",
                instanceId: "codex:local",
                model: "kimi-k3.1-pro",
                reasoningEffort: "minimal",
                schedule: { kind: "cron", cron: "0 10 * * *", timezone: "Asia/Shanghai" },
                enabled: true,
                status: "active",
                nextRunAtMs: now + 7200_000,
                recentRuns: [],
              },
            ],
          },
        });
        const prevParentModel = mock.state.threads.get("thread-parent-1").model;
        const prevParentEffort = mock.state.threads.get("thread-parent-1").reasoningEffort;
        mock.state.threads.get("thread-parent-1").model = "kimi-k3.1-pro";
        mock.state.threads.get("thread-parent-1").reasoningEffort = "xhigh";

        let preloadScriptId = null;
        try {
          const added = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
            source: `window.__ELVES_CLIENT__ = { open() {} };`,
          });
          preloadScriptId = added?.identifier || null;
          await cdp.eval(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} })()`);
          await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
          await cdp.navigateAndWaitLoad(`${mock.origin}/index.html`);
          await waitFor(
            `document.querySelectorAll("#sidebar-content .thread-row").length >= 2 && document.getElementById("connection-state")?.classList.contains("online")`,
          );

          // 1) 同模型（kimi-k3.1-pro）在会话输入区模型菜单中的思考深度文案
          await cdp.clickSelector('#sidebar-content .thread-row[data-thread-id="thread-parent-1"] .thread-link');
          await waitFor(`document.querySelector("main.conversation")?.dataset.threadId === "thread-parent-1"`);
          await waitFor(`(() => {
            const btn = document.getElementById("model-button");
            const text = btn?.textContent || "";
            return Boolean(btn && !btn.disabled && text.includes("Kimi K3.1 Pro") && text.includes("极高"));
          })()`);
          await cdp.clickSelector("#model-button");
          const composerEffortLabels = await waitFor(`(() => {
          const menu = document.getElementById("model-settings");
          if (!menu || menu.hidden) return null;
          const items = [...menu.querySelectorAll(".effort-options .model-option-label")].map(n => n.textContent.trim());
          return items.length >= 6 ? items : null;
        })()`);
          assert.deepEqual(
            composerEffortLabels,
            ["轻度", "中", "高", "极高", "Max", "Ultra"],
            "会话输入区模型菜单应按真源显示中文与 Max/Ultra（过滤 minimal）",
          );
          await cdp.pressEscape();
          await waitFor(`document.getElementById("model-settings")?.hidden === true`);

          // 2) 切到本机主导航「定时任务」：验证任务列表卡片底栏摘要显示中文（极高 / 最低）而非英文
          const navScheduledSel = 'nav.main-navigation button[aria-label="定时任务"]';
          await waitFor(`!!document.querySelector(${JSON.stringify(navScheduledSel)})`);
          await cdp.clickSelector(navScheduledSel);
          const cardTexts = await waitFor(`(() => {
          const rows = [...document.querySelectorAll("#scheduled-workspace .scheduled-row:not(.scheduled-row-skeleton)")];
          if (rows.length < 2) return null;
          const texts = rows.map(r => (r.textContent || "").trim());
          return texts.every(Boolean) ? texts : null;
        })()`);
          assert.ok(cardTexts[0].includes("极高") && !cardTexts[0].includes("Xhigh"), `任务卡片 1 应显示“极高”而非 Xhigh：${cardTexts[0]}`);
          assert.ok(cardTexts[1].includes("最低") && !cardTexts[1].includes("Minimal"), `任务卡片 2 应显示“最低”而非 Minimal：${cardTexts[1]}`);

          // 3) 打开「新建定时任务」，验证初始即自动选中有效档位（无“默认/尚未选择”幽灵态）且菜单全部中文与 Max/Ultra
          await cdp.clickSelector("#scheduled-workspace .scheduled-primary-button");
          await waitFor(`document.getElementById("scheduled-effort")?.disabled === false`);
          const initialEffortState = await cdp.eval(`(() => {
          const trigger = document.getElementById("scheduled-effort");
          return {
            value: trigger?.value || "",
            label: trigger?.textContent?.trim() || "",
            title: trigger?.title || "",
            ariaDescription: trigger?.getAttribute("aria-description") || ""
          };
        })()`);
          assert.equal(initialEffortState.value, "medium", "新建任务加载有目录模型后应自动选中默认/中档，不得停在空幽灵态");
          assert.equal(initialEffortState.label, "中", "新建任务初始触发器应显示中文“中”");
          assert.equal(initialEffortState.title, "选择思考深度：中", "初始悬停提示不得出现“尚未选择”幽灵文案");
          assert.equal(initialEffortState.ariaDescription, "当前选择：中", "初始无障碍描述不得出现“尚未选择”幽灵文案");
          await cdp.clickSelector("#scheduled-effort");
          const scheduledMenuLabels = await waitFor(`(() => {
          const trigger = document.getElementById("scheduled-effort");
          const popupId = trigger?.getAttribute("aria-controls");
          const popup = popupId ? document.getElementById(popupId) : null;
          if (!popup || popup.hidden) return null;
          const items = [...popup.querySelectorAll('.menu-item .menu-item-name')].map(n => n.textContent.trim());
          return items.length >= 7 ? items : null;
        })()`);
          assert.deepEqual(
            scheduledMenuLabels,
            ["最低", "轻度", "中", "高", "极高", "Max", "Ultra"],
            "新建定时任务同一模型的思考深度选项必须统一显示中文与 Max/Ultra，不得出现 Minimal/Low/Medium/High/Xhigh",
          );

          // 点击「极高」后，触发器展示中文“极高”，底层协议 value 仍为原始英文 "xhigh"
          await cdp.eval(`(() => {
          const trigger = document.getElementById("scheduled-effort");
          const popup = document.getElementById(trigger?.getAttribute("aria-controls") || "");
          const opt = [...(popup?.querySelectorAll('.menu-item') || [])].find(n => n.textContent.trim() === "极高");
          opt?.click();
        })()`);
          const selectedEffortState = await waitFor(`(() => {
          const trigger = document.getElementById("scheduled-effort");
          if (!trigger || trigger.value !== "xhigh") return null;
          return { value: trigger.value, label: trigger.textContent.trim() };
        })()`);
          assert.equal(selectedEffortState.value, "xhigh", "底层提交协议值必须保持原始英文 xhigh");
          assert.equal(selectedEffortState.label, "极高", "触发器可见文案必须显示中文 极高");
          assert.equal(cdp.exceptions.length, 0, `UI-004 真实浏览器验收不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
        } finally {
          if (preloadScriptId) {
            try {
              await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: preloadScriptId });
            } catch {}
          }
          mock.state.desktopTransport = false;
          mock.state.onReadModels = null;
          mock.state.onReadScheduledTasks = null;
          mock.state.onReadScheduledTaskPreview = null;
          mock.state.threads.get("thread-parent-1").model = prevParentModel;
          mock.state.threads.get("thread-parent-1").reasoningEffort = prevParentEffort;
        }
      });

      await t.test("真实浏览器验收（OPT-001）：新建会话切换实例后先用已有模型目录，不再清空等待网络；Claude 无需等加载即可发送", async () => {
        cdp.exceptions.length = 0;
        const claudeInstance = "claude:wsl:test";
        const modelRequests = [];
        mock.state.claudeSessionsEnabled = true;
        mock.state.extraInstances = [{ id: claudeInstance, backend: "claude", label: "Claude Test", ready: true, enabled: true }];
        mock.state.modelsDelayMs = 0;
        mock.state.onReadModels = async body => {
          modelRequests.push({ backend: body.backend, instanceId: body.instanceId, at: Date.now() });
          if (mock.state.modelsDelayMs) await new Promise(resolve => setTimeout(resolve, mock.state.modelsDelayMs));
          const claude = body.backend === "claude";
          return {
            status: 200,
            body: {
              ok: true,
              catalogComplete: true,
              ultraReasoningEnabled: true,
              defaultModel: claude ? "claude-opus-x" : "gpt-5.4",
              defaultReasoningEffort: "medium",
              data: [
                {
                  id: claude ? "claude-opus-x" : "gpt-5.4",
                  model: claude ? "claude-opus-x" : "gpt-5.4",
                  displayName: claude ? "Claude Opus X" : "GPT-5.4",
                  supportedReasoningEfforts: [{ reasoningEffort: "medium", label: "Medium" }],
                },
              ],
            },
          };
        };
        const modelLabel = () => cdp.eval(`document.querySelector("#model-button .model-name")?.textContent || ""`);
        const switchInstance = id =>
          cdp.eval(`(async () => {
        (await import("/features/composer/new-chat.js")).setCreationBackend(${JSON.stringify(id)});
      })()`);
        try {
          await cdp.eval(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} })()`);
          await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
          await cdp.navigateAndWaitLoad(`${mock.origin}/index.html`);
          await waitFor(
            `!!document.querySelector("main.conversation")?.dataset.paneId && document.querySelectorAll("#sidebar-content .thread-row").length >= 1`,
          );
          // 与 UI-006 验收相同：在页面里启用 Claude 实例并重载侧栏，让新建会话的实例选择器出现它。
          await cdp.eval(`(async () => {
          const theme = await import("/features/appearance/theme.js");
          const actions = await import("/core/actions.js");
          theme.appearance.sessionTypes = { ...(theme.appearance.sessionTypes || {}), codex: true, claude: true };
          theme.appearance.sessionInstances = { ...(theme.appearance.sessionInstances || {}), "codex:local": true, ${JSON.stringify(claudeInstance)}: true };
          await actions.loadSidebar();
          actions.renderSidebar();
        })()`);
          await cdp.eval(`(async () => { await (await import("/features/conversation/selection.js")).startNewChat(); })()`);
          await waitFor(`(async () => (await import("/core/pane-registry.js")).readMainSessionState().creating === true)()`);

          // 1) 首次使用 Claude 实例：没有已有数据，必须等网络返回（这是必要的加载，不属于本次放宽）。
          await switchInstance(claudeInstance);
          await waitFor(`document.querySelector("#model-button .model-name")?.textContent === "Claude Opus X"`, 8000);
          // 目录写入读缓存是异步的；等它落盘后，后面“切走再切回”才有已有数据可用。
          await waitFor(`(async () => {
          const { readCache } = await import("/core/stores.js");
          const { readScope } = await import("/features/session/thread-cache.js");
          return Boolean(await readCache.get(readScope, "models", ${JSON.stringify(claudeInstance)}));
        })()`);

          // 2) 切到 Codex 再回到 Claude；此时让服务端的模型接口变慢 3 秒，模拟 agy / Claude CLI 冷启动。
          await switchInstance("codex:local");
          await waitFor(
            `(() => {
          const label = document.querySelector("#model-button .model-name")?.textContent || "";
          return label && label !== "Claude Opus X" && label !== "正在读取模型…";
        })()`,
            8000,
          );
          mock.state.modelsDelayMs = 3000;
          const claudeRequestsBefore = modelRequests.filter(item => item.backend === "claude").length;
          const switchedAt = Date.now();
          await switchInstance(claudeInstance);
          await waitFor(`document.querySelector("#model-button .model-name")?.textContent === "Claude Opus X"`, 1500);
          const shownAfterMs = Date.now() - switchedAt;
          assert.ok(shownAfterMs < 1500, `切回已用过的实例应立即显示已有模型，实际等待 ${shownAfterMs}ms`);
          assert.equal(await modelLabel(), "Claude Opus X", "模型按钮不得停在“正在读取模型…”");

          // 3) 已有数据期间模型菜单可直接选择，不出现“正在读取可用模型…”占位。
          await cdp.clickSelector("#model-button");
          await waitFor(`document.getElementById("model-settings")?.hidden === false`);
          const menu = await cdp.eval(`(() => {
          const root = document.getElementById("model-settings");
          return { text: root.textContent || "", options: root.querySelectorAll(".model-option").length };
        })()`);
          assert.ok(menu.options >= 1, `已有目录时菜单应直接列出模型：${menu.text}`);
          assert.ok(!menu.text.includes("正在读取可用模型"), "已有目录时菜单不得显示加载占位");
          await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
          await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
          await waitFor(`document.getElementById("model-settings")?.hidden === true`);

          // 4) Claude 新会话不再因目录未加载而禁用发送（原先返回 claude-models）。
          await cdp.eval(`(() => {
          const prompt = document.getElementById("prompt");
          prompt.focus();
          prompt.value = "OPT-001 验收消息";
          prompt.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
          await waitFor(`document.getElementById("send")?.disabled === false`, 1500);

          // 5) 目录仍在有效期内，不应为这次切换再发起一次模型目录请求。
          assert.equal(modelRequests.filter(item => item.backend === "claude").length, claudeRequestsBefore, "已有新鲜目录时切回实例不需要重新请求模型目录");
          assert.equal(cdp.exceptions.length, 0, `OPT-001 真实浏览器验收不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
        } finally {
          mock.state.modelsDelayMs = 0;
          mock.state.onReadModels = null;
          mock.state.claudeSessionsEnabled = false;
          mock.state.extraInstances = [];
        }
      });

      await t.test(
        "真实浏览器验收（OPT-001 重启与中间态回归）：开启 sharedSettings 刷新页面后新建会话直接命中历史缓存，加载与切换期间绝不出现“模型信息暂不可用”",
        async () => {
          cdp.exceptions.length = 0;
          const agyInstance = "antigravity:local";
          const coldClaudeInstance = "claude:wsl:cold";
          const modelRequests = [];
          mock.state.sharedSettingsEnabled = true;
          mock.state.sharedSettingsRevision = 1;
          mock.state.sharedSettingsEpoch = "shared-epoch-opt001-1";
          mock.state.sharedInstanceRevision = 0;
          mock.state.sharedNewChat = { [agyInstance]: { model: "gemini-4-neon", reasoningEffort: "xhigh" } };
          mock.state.claudeSessionsEnabled = true;
          mock.state.antigravitySessionsEnabled = true;
          mock.state.sharedSessionInstances = { "codex:local": true, [agyInstance]: true, [coldClaudeInstance]: true };
          mock.state.extraInstances = [
            { id: agyInstance, backend: "antigravity", label: "Antigravity", ready: true, enabled: true },
            { id: coldClaudeInstance, backend: "claude", label: "Claude Cold", ready: true, enabled: true },
          ];
          mock.state.modelsDelayMs = 0;
          mock.state.onReadModels = async body => {
            modelRequests.push({ backend: body.backend, instanceId: body.instanceId, at: Date.now() });
            if (mock.state.modelsDelayMs) await new Promise(resolve => setTimeout(resolve, mock.state.modelsDelayMs));
            if (body.backend === "antigravity") {
              return {
                status: 200,
                body: {
                  ok: true,
                  backend: "antigravity",
                  catalogComplete: true,
                  defaultModel: "gemini-4-neon",
                  defaultReasoningEffort: "xhigh",
                  data: [
                    {
                      id: "gemini-4-neon",
                      model: "gemini-4-neon",
                      displayName: "Gemini 4 Neon",
                      supportedReasoningEfforts: [
                        { reasoningEffort: "high", label: "High" },
                        { reasoningEffort: "xhigh", label: "XHigh" },
                      ],
                    },
                  ],
                },
              };
            }
            if (body.backend === "claude") {
              return {
                status: 200,
                body: {
                  ok: true,
                  backend: "claude",
                  catalogComplete: true,
                  defaultModel: "claude-sonnet-cold",
                  defaultReasoningEffort: "high",
                  data: [
                    {
                      id: "claude-sonnet-cold",
                      model: "claude-sonnet-cold",
                      displayName: "Claude Sonnet Cold",
                      supportedReasoningEfforts: [{ reasoningEffort: "high", label: "High" }],
                    },
                  ],
                },
              };
            }
            return {
              status: 200,
              body: {
                ok: true,
                backend: "codex",
                catalogComplete: true,
                ultraReasoningEnabled: true,
                defaultModel: "gpt-5.4",
                defaultReasoningEffort: "medium",
                data: [
                  {
                    id: "gpt-5.4",
                    model: "gpt-5.4",
                    displayName: "GPT-5.4",
                    supportedReasoningEfforts: [{ reasoningEffort: "medium", label: "Medium" }],
                  },
                ],
              },
            };
          };
          try {
            await cdp.eval(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} })()`);
            await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
            await cdp.navigateAndWaitLoad(`${mock.origin}/index.html`);
            await waitFor(
              `!!document.querySelector("main.conversation")?.dataset.paneId && document.querySelectorAll("#sidebar-content .thread-row").length >= 1`,
            );

            // 1) 首次进入新建会话并切到 Antigravity，让其完整模型目录落盘到真实 IndexedDB
            await cdp.eval(`(async () => {
          const { startNewChat } = await import("/features/conversation/selection.js");
          const { setCreationBackend } = await import("/features/composer/new-chat.js");
          await startNewChat();
          setCreationBackend(${JSON.stringify(agyInstance)});
        })()`);
            await waitFor(`document.querySelector("#model-button .model-name")?.textContent === "Gemini 4 Neon"`, 8000);
            await waitFor(`(async () => {
            const { readCache } = await import("/core/stores.js");
            const { readScope } = await import("/features/session/thread-cache.js");
            return Boolean(await readCache.get(readScope, "models", ${JSON.stringify(agyInstance)}));
          })()`);

            // 2) 模拟重启/刷新页面（携带新的服务端 sharedSettings epoch，且让 /api/read/models 延迟 2.5s），不等待预热 0ms 立即新建并切实例
            mock.state.sharedSettingsEpoch = "shared-epoch-opt001-restarted";
            mock.state.modelsDelayMs = 2500;
            const agyRequestsBeforeReload = modelRequests.filter(item => item.backend === "antigravity").length;
            await cdp.navigateAndWaitLoad(`${mock.origin}/index.html`);
            await waitFor(
              `!!document.querySelector("main.conversation")?.dataset.paneId && document.querySelectorAll("#sidebar-content .thread-row").length >= 1`,
            );

            // 安装 MutationObserver 记录新建会话与切换实例期间 #model-button 出现过的每一帧文案
            await cdp.eval(`(() => {
          const btn = document.getElementById("model-button");
          window.__opt001ModelLabels = [btn?.querySelector(".model-name")?.textContent || btn?.textContent || ""];
          window.__opt001ModelObserver = new MutationObserver(() => {
            window.__opt001ModelLabels.push(btn?.querySelector(".model-name")?.textContent || btn?.textContent || "");
          });
          window.__opt001ModelObserver.observe(btn, { childList: true, subtree: true, characterData: true });
        })()`);

            const startedAt = Date.now();
            await cdp.eval(`(async () => {
          const { startNewChat } = await import("/features/conversation/selection.js");
          const { setCreationBackend } = await import("/features/composer/new-chat.js");
          await startNewChat();
          setCreationBackend(${JSON.stringify(agyInstance)});
        })()`);
            await waitFor(`document.querySelector("#model-button .model-name")?.textContent === "Gemini 4 Neon"`, 1000);
            const elapsedMs = Date.now() - startedAt;
            const observedAfterRestart = await cdp.eval(`window.__opt001ModelLabels.slice()`);
            assert.ok(elapsedMs < 1000, `重启后新建会话切到 Antigravity 应直接命中历史缓存，实际耗时 ${elapsedMs}ms`);
            assert.equal(
              modelRequests.filter(item => item.backend === "antigravity").length,
              agyRequestsBeforeReload,
              "重启后 Antigravity 历史缓存仍新鲜，不应被冷启动 sharedSettings 误删并重新请求网络",
            );
            assert.ok(
              !observedAfterRestart.some(text => text.includes("模型信息暂不可用")),
              `重启后新建会话切实例期间绝不得出现“模型信息暂不可用”，实际观察：${JSON.stringify(observedAfterRestart)}`,
            );

            // 2.5) 将缓存老化到 58 分钟（>55 分钟、仍在 7 天回退期内），确认刷新后仍立即展示缓存并仅在后台静默核对
            await cdp.eval(`(async () => {
          const { readCache } = await import("/core/stores.js");
          const { readScope } = await import("/features/session/thread-cache.js");
          const saved = await readCache.get(readScope, "models", ${JSON.stringify(agyInstance)});
          if (saved) {
            await readCache.put(readScope, "models", ${JSON.stringify(agyInstance)}, { ...saved, loadedAt: Date.now() - 58 * 60 * 1000 });
          }
        })()`);
            const agyBeforeStaleReload = modelRequests.filter(item => item.backend === "antigravity").length;
            await cdp.navigateAndWaitLoad(`${mock.origin}/index.html`);
            await waitFor(
              `!!document.querySelector("main.conversation")?.dataset.paneId && document.querySelectorAll("#sidebar-content .thread-row").length >= 1`,
            );
            await cdp.eval(`(() => {
          const btn = document.getElementById("model-button");
          window.__opt001ModelLabels = [btn?.querySelector(".model-name")?.textContent || btn?.textContent || ""];
          window.__opt001ModelObserver = new MutationObserver(() => {
            window.__opt001ModelLabels.push(btn?.querySelector(".model-name")?.textContent || btn?.textContent || "");
          });
          window.__opt001ModelObserver.observe(btn, { childList: true, subtree: true, characterData: true });
        })()`);
            const staleStart = Date.now();
            await cdp.eval(`(async () => {
          const { startNewChat } = await import("/features/conversation/selection.js");
          const { setCreationBackend } = await import("/features/composer/new-chat.js");
          await startNewChat();
          setCreationBackend(${JSON.stringify(agyInstance)});
        })()`);
            await waitFor(`document.querySelector("#model-button .model-name")?.textContent === "Gemini 4 Neon"`, 1000);
            assert.ok(Date.now() - staleStart < 1000, "超过 55 分钟的缓存快照也应立即显示，不得等待 2.5s 后台核对");
            await waitFor(() => modelRequests.filter(item => item.backend === "antigravity").length > agyBeforeStaleReload);
            assert.ok(modelRequests.filter(item => item.backend === "antigravity").length > agyBeforeStaleReload, "超过 55 分钟的缓存快照应在后台发起静默刷新");
            const observedStale = await cdp.eval(`window.__opt001ModelLabels.slice()`);
            assert.ok(
              !observedStale.some(text => text.includes("模型信息暂不可用")),
              `超 55 分钟缓存重启切实例不得出现“模型信息暂不可用”，实际观察：${JSON.stringify(observedStale)}`,
            );

            // 3) 切到从未缓存过的冷实例（2.5s 网络延迟）：同步首帧与整个等待期间应显示“正在读取模型…”，绝不得停在“模型信息暂不可用”
            await cdp.eval(`(() => { window.__opt001ModelLabels = []; })()`);
            await cdp.eval(`(async () => {
          const { setCreationBackend } = await import("/features/composer/new-chat.js");
          setCreationBackend(${JSON.stringify(coldClaudeInstance)});
        })()`);
            await waitFor(`document.querySelector("#model-button .model-name")?.textContent === "正在读取模型…"`, 1000);
            const midFlightText = await cdp.eval(`document.querySelector("#model-button .model-name")?.textContent || ""`);
            assert.equal(midFlightText, "正在读取模型…", `冷实例首次加载在途期间应显示“正在读取模型…”，实际：${midFlightText}`);
            await waitFor(`document.querySelector("#model-button .model-name")?.textContent === "Claude Sonnet Cold"`, 6000);
            const observedCold = await cdp.eval(`(() => {
          window.__opt001ModelObserver?.disconnect();
          return window.__opt001ModelLabels.slice();
        })()`);
            assert.ok(
              !observedCold.some(text => text.includes("模型信息暂不可用")),
              `冷实例首次加载全过程绝不得出现“模型信息暂不可用”，实际观察：${JSON.stringify(observedCold)}`,
            );
            assert.equal(cdp.exceptions.length, 0, `OPT-001 重启与中间态验收不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
          } finally {
            mock.state.modelsDelayMs = 0;
            mock.state.onReadModels = null;
            mock.state.sharedSettingsEnabled = false;
            mock.state.sharedSettingsEpoch = "";
            mock.state.sharedSettingsRevision = 1;
            mock.state.sharedInstanceRevision = 0;
            mock.state.sharedSessionInstances = null;
            mock.state.sharedNewChat = null;
            mock.state.claudeSessionsEnabled = false;
            mock.state.antigravitySessionsEnabled = false;
            mock.state.extraInstances = [];
          }
        },
      );

      await t.test("真实浏览器验收（OPT-001）：定时任务表单与提示词优化设置先用已有模型目录，后台核对不覆盖用户选择", async () => {
        cdp.exceptions.length = 0;
        const modelRequests = { started: 0, finished: 0 };
        mock.state.desktopTransport = true;
        mock.state.promptOptimizationSettings = true;
        mock.state.modelsDelayMs = 0;
        const efforts = [
          { reasoningEffort: "medium", label: "Medium" },
          { reasoningEffort: "high", label: "High" },
          { reasoningEffort: "xhigh", label: "Xhigh" },
        ];
        mock.state.onReadModels = async () => {
          modelRequests.started += 1;
          if (mock.state.modelsDelayMs) await new Promise(resolve => setTimeout(resolve, mock.state.modelsDelayMs));
          modelRequests.finished += 1;
          const refreshedModels = mock.state.modelsDelayMs
            ? [{ id: "kimi-k3.1-refreshed", model: "kimi-k3.1-refreshed", displayName: "Kimi K3.1 Refreshed", supportedReasoningEfforts: efforts }]
            : [];
          return {
            status: 200,
            body: {
              ok: true,
              catalogComplete: true,
              ultraReasoningEnabled: true,
              defaultModel: "kimi-k3.1-pro",
              defaultReasoningEffort: "medium",
              data: [
                { id: "kimi-k3.1-pro", model: "kimi-k3.1-pro", displayName: "Kimi K3.1 Pro", supportedReasoningEfforts: efforts },
                { id: "kimi-k3.1-fast", model: "kimi-k3.1-fast", displayName: "Kimi K3.1 Fast", supportedReasoningEfforts: efforts },
                ...refreshedModels,
              ],
            },
          };
        };
        let preloadScriptId = null;
        try {
          const added = await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__ELVES_CLIENT__ = { open() {} };` });
          preloadScriptId = added?.identifier || null;
          await cdp.eval(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} })()`);
          await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
          await cdp.navigateAndWaitLoad(`${mock.origin}/index.html`);
          // 等待 WS 建连与首轮启动刷新完全落稳，避免延迟到达的 remote/connected 重刷在输入 /open 中途覆写输入态或关闭斜杠菜单
          await waitFor(`(async () => {
            const st = await import("/core/state.js");
            const reg = await import("/core/pane-registry.js");
            const mp = reg.getMainConversationPane();
            return st.getConnected() === true
              && Boolean(mp && !mp.hasInFlightRead?.())
              && document.querySelectorAll("#sidebar-content .thread-row").length >= 2;
          })()`);
          // 1) 先让会话输入区读一次目录，写入本机缓存；之后两个表单才有“已有数据”。
          await cdp.clickSelector('#sidebar-content .thread-row[data-thread-id="thread-parent-1"] .thread-link');
          await waitFor(`document.querySelector("main.conversation")?.dataset.threadId === "thread-parent-1"`);
          await waitFor(`(() => !!document.querySelector("#model-button .model-name")?.textContent)()`);
          await waitFor(`(async () => {
          const { readCache } = await import("/core/stores.js");
          const { readScope } = await import("/features/session/thread-cache.js");
          return Boolean(await readCache.get(readScope, "models", "global"));
        })()`);

          // 2) 服务端模型接口变慢 3 秒，模拟 CLI 冷启动。
          mock.state.modelsDelayMs = 3000;
          const finishedBefore = modelRequests.finished;

          // 3) 定时任务新建表单：模型与思考深度应在 1.5 秒内可选，不停在“等待目录…”。
          const navScheduledSel = 'nav.main-navigation button[aria-label="定时任务"]';
          await waitFor(`!!document.querySelector(${JSON.stringify(navScheduledSel)})`);
          await cdp.clickSelector(navScheduledSel);
          await waitFor(`!!document.querySelector("#scheduled-workspace .scheduled-primary-button")`);
          await cdp.clickSelector("#scheduled-workspace .scheduled-primary-button");
          await waitFor(
            `(() => {
          const model = document.getElementById("scheduled-model");
          const effort = document.getElementById("scheduled-effort");
          return model && !model.disabled && effort && !effort.disabled
            && (model.textContent || "").includes("Kimi K3.1 Pro") && !(model.textContent || "").includes("等待目录");
        })()`,
            1500,
          );
          // 4) 刷新期间用户把思考深度改成“极高”；服务端回包后必须保留，不被默认值覆盖。
          await cdp.clickSelector("#scheduled-effort");
          await waitFor(`(() => {
          const trigger = document.getElementById("scheduled-effort");
          const popup = document.getElementById(trigger?.getAttribute("aria-controls") || "");
          return Boolean(popup && !popup.hidden && [...popup.querySelectorAll(".menu-item")].some(n => n.textContent.trim() === "极高"));
        })()`);
          await cdp.eval(`(() => {
          const trigger = document.getElementById("scheduled-effort");
          const popup = document.getElementById(trigger?.getAttribute("aria-controls") || "");
          [...(popup?.querySelectorAll(".menu-item") || [])].find(n => n.textContent.trim() === "极高")?.click();
        })()`);
          await waitFor(`document.getElementById("scheduled-effort")?.value === "xhigh"`);
          await waitFor(() => modelRequests.finished > finishedBefore, 5000);
          assert.ok(modelRequests.finished > finishedBefore, "定时任务表单应在后台向服务端核对模型目录");
          await waitFor(`document.getElementById("scheduled-model")?.selectOptions?.some(opt => opt.value === "kimi-k3.1-refreshed") === true`, 3000);
          const afterRefresh = await cdp.eval(`(() => ({
          effort: document.getElementById("scheduled-effort")?.value,
          model: document.getElementById("scheduled-model")?.textContent?.trim(),
          modelDisabled: document.getElementById("scheduled-model")?.disabled
        }))()`);
          assert.equal(afterRefresh.effort, "xhigh", "后台核对返回后不得覆盖用户刚选的思考深度");
          assert.ok(afterRefresh.model.includes("Kimi K3.1 Pro") && afterRefresh.modelDisabled === false, `模型选择应保持可用：${afterRefresh.model}`);

          // 5) 提示词优化设置：同样在 1.5 秒内可选，保存按钮不因读取而禁用。
          // 会话能力在页面启动时已读取，这里直接在页面内打开“提示词优化设置”能力后再进入弹窗。
          await cdp.eval(`(async () => {
          const { session } = await import("/core/state.js");
          session.capabilities = { ...(session.capabilities || {}), promptOptimizationSettings: true };
          // mock 不提供共享设置快照；这里只让弹窗读取设置时视为已就绪，模型目录路径仍走真实实现。
          const { sharedSettingsState } = await import("/features/settings/shared-state.js");
          Object.assign(sharedSettingsState, { ready: true, error: "" });
          (await import("/features/composer/prompt-optimization.js")).openPromptOptimizationSettings();
        })()`);
          await waitFor(
            `(() => {
          const model = document.getElementById("prompt-optimization-model");
          return model && !model.disabled && (model.textContent || "").includes("Kimi") && !(model.textContent || "").includes("正在读取模型");
        })()`,
            1500,
          );
          assert.equal(cdp.exceptions.length, 0, `OPT-001 表单验收不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
        } finally {
          if (preloadScriptId) {
            try {
              await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: preloadScriptId });
            } catch {}
          }
          mock.state.modelsDelayMs = 0;
          mock.state.desktopTransport = false;
          mock.state.promptOptimizationSettings = false;
          mock.state.onReadModels = null;
        }
      });
    } finally {
      mock.closeAllWs();
      await browser.close();
      await new Promise(resolve => mock.server.close(resolve));
    }
  });

  test("UI-003 真实无头浏览器回归：全库指针态防误亮焦点框、悬停操作栏防滞留与键盘 1px 内描边统一", async t => {
    if (!sharedBrowser) {
      t.skip("当前环境未检测到 Chrome / Edge / Chromium，跳过 UI-003 真实浏览器回归");
      return;
    }

    const html = `<!doctype html>
<html lang="zh-CN" data-input-modality="pointer">
<head>
  <meta charset="utf-8">
  <title>UI-003 Full Focus Governance Regression</title>
  <link rel="stylesheet" href="/style.css">
  <style>
    body { margin: 0; background: var(--bg); color: var(--text); display: flex; gap: 16px; }
    .sidebar { width: 260px; height: 480px; display: flex; flex-direction: column; }
    .sidebar-content { flex: 1; overflow-y: scroll; }
    .main-area { padding: 16px; display: flex; flex-direction: column; gap: 12px; width: 420px; }
    .main-area .appearance-screen { min-height: 0; height: auto; padding: 0; }
  </style>
</head>
<body>
  <aside class="sidebar">
    <div class="sidebar-content" id="sidebar-content">
      <div class="thread-row selected" id="row1" data-thread-id="t1">
        <button type="button" class="thread-link"><span class="thread-copy"><span class="thread-label">继续之前的对话</span><span class="thread-project">CodexPlusPlus</span></span></button>
        <span class="thread-state unread"></span>
      </div>
      <div class="project-header" id="proj1" style="display:flex;align-items:center">
        <button type="button" id="proj-title" class="project-title">CodexPlusPlus</button>
        <button type="button" id="proj-menu" class="icon-button row-menu-button" aria-haspopup="menu" aria-expanded="false">...</button>
      </div>
      <div id="select-host"></div>
      <div style="height:600px"></div>
    </div>
  </aside>
  <main class="main-area">
    <button id="vis-confirm-btn" type="button" class="ui-button ui-button--secondary">打开确认框</button>
    <button id="vis-form-btn" type="button" class="ui-button ui-button--secondary">打开表单弹窗</button>
    <button id="img-thumb-btn" type="button" class="file-image-trigger">预览图片</button>
    <button id="send" type="button" class="send-button" style="width:28px;height:28px;border-radius:50%">↑</button>
    <div class="user-message" id="user-msg-1">
      <div class="user-bubble">hello</div>
      <div class="message-action-space">
        <div class="message-actions user-message-action">
          <button id="msg-copy-btn" type="button" class="message-action-button">复制</button>
        </div>
      </div>
    </div>
    <div class="session-files-list">
      <button id="file-tree-item" type="button" class="session-tools-file" role="treeitem">README.md</button>
    </div>
    <button id="reader-tab-item" type="button" class="workspace-reader-tab-select">Tab 1</button>
    <button id="perm-btn" type="button" class="permission-button">权限模式</button>
    <div class="appearance-screen">
      <h2 id="settings-heading" tabindex="-1">设置</h2>
      <button id="app-select-btn" type="button" class="select-trigger">默认主题</button>
      <div id="settings-action-input-host"></div>
    </div>
    <div id="dt-host"></div>
    <div id="action-input-host"></div>
    <input id="ctx-text-input" type="text" class="ui-input" value="hello world">
    <div id="code-scroll" tabindex="0">const x = 1;</div>
    <details open>
      <summary id="test-summary">变更摘要</summary>
      <a id="test-link" href="#demo">外部链接</a>
    </details>
  </main>
  <script type="module">
    import { setConnected } from "/core/state.js";
    import { rowMenu, bindSidebarRowMenu } from "/features/sidebar/actions.js";
    import { confirmAction, createModalDialog } from "/ui/dialog.js";
    import { createDateTimePicker } from "/ui/datetime.js";
    import { createActionInput } from "/ui/input.js";
    import { bindImageContextMenu } from "/ui/media-menu.js";
    import { installTextContextMenu } from "/ui/text-context-menu.js";
    import { openPopup } from "/ui/popup.js";
    import { selectControl } from "/ui/select.js";
    import { installGlobalInputHandlers } from "/features/global-input.js";
    setConnected(true);
    installGlobalInputHandlers();
    installTextContextMenu({ isDesktopClient: () => true });
    const row1 = document.getElementById("row1");
    const menu1 = rowMenu("menu1", "继续之前的对话 的会话菜单", [
      {
        value: "rename",
        label: "重命名",
        action: () => {
          const modal = createModalDialog({ id: "rename-thread-dialog", title: "重命名会话", showFooter: false });
          const saveBtn = document.createElement("button");
          saveBtn.type = "button";
          saveBtn.textContent = "保存";
          saveBtn.onclick = () => modal.close("saved");
          modal.body.append(saveBtn);
          modal.open({ initialFocus: saveBtn });
        }
      },
      {
        value: "delete",
        label: "删除会话",
        danger: true,
        action: () => { void confirmAction("删除会话", "将永久删除该会话。确定删除吗？", "删除会话", true); }
      }
    ]);
    row1.append(menu1);
    bindSidebarRowMenu(row1, menu1);
    const sel = selectControl("sel1", "测试选择", [{ value: "a", label: "Alpha 选项" }, { value: "b", label: "Beta 选项" }], "a", "select-trigger--md");
    document.getElementById("select-host").append(sel);
    const dt = createDateTimePicker({ id: "dt1", triggerMode: "icon", value: "2026-12-06 10:00" });
    document.getElementById("dt-host").append(dt);
    const copyActionBtn = document.createElement("button");
    copyActionBtn.id = "action-copy-btn";
    copyActionBtn.type = "button";
    copyActionBtn.textContent = "复制";
    const actionInput = createActionInput({ id: "action-field-1", value: "https://example.test", readOnly: true, actions: [copyActionBtn] });
    actionInput.wrap.id = "action-wrap-1";
    document.getElementById("action-input-host").append(actionInput.wrap);
    const settingsEyeBtn = document.createElement("button");
    settingsEyeBtn.id = "settings-eye-btn";
    settingsEyeBtn.type = "button";
    settingsEyeBtn.textContent = "显隐";
    const settingsActionInput = createActionInput({ id: "settings-key-field", value: "sk-test", type: "password", actions: [settingsEyeBtn] });
    settingsActionInput.wrap.id = "settings-action-wrap";
    document.getElementById("settings-action-input-host").append(settingsActionInput.wrap);
    const imgThumbBtn = document.getElementById("img-thumb-btn");
    const fakeImg = document.createElement("img");
    fakeImg.src = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
    bindImageContextMenu(imgThumbBtn, fakeImg);
    document.getElementById("proj-title").setAttribute("aria-expanded", "true");

    document.getElementById("vis-confirm-btn").onclick = () => {
      void confirmAction("确认操作", "确定继续吗？", "确定", true);
    };
    document.getElementById("vis-form-btn").onclick = () => {
      const m = createModalDialog({ id: "vis-form-dialog", title: "编辑表单", showFooter: false });
      const inp = document.createElement("input");
      inp.id = "vis-form-input";
      inp.className = "ui-input";
      const form = document.createElement("form");
      form.onsubmit = event => { event.preventDefault(); m.close("saved"); };
      form.append(inp);
      m.body.append(form);
      m.open({ initialFocus: inp });
    };
    document.getElementById("img-thumb-btn").onclick = () => {
      const dlg = document.createElement("dialog");
      dlg.id = "image-preview-dialog";
      const trigger = document.activeElement;
      const close = document.createElement("button");
      close.textContent = "关闭";
      close.onclick = () => dlg.close();
      dlg.append(close);
      document.body.append(dlg);
      dlg.onclose = () => {
        dlg.remove();
        if (trigger?.isConnected && document.activeElement === document.body) trigger.focus({ preventScroll: true });
      };
      dlg.showModal();
      close.focus();
    };
    const fileItem = document.getElementById("file-tree-item");
    fileItem.menuOptions = [{ value: "open", label: "打开文件", action: () => {} }];
    fileItem.oncontextmenu = e => { e.preventDefault(); openPopup(fileItem, { position: { x: e.clientX, y: e.clientY } }); };
    const tabItem = document.getElementById("reader-tab-item");
    tabItem.menuOptions = [{ value: "close", label: "关闭全部", action: () => {} }];
    tabItem.oncontextmenu = e => { e.preventDefault(); openPopup(tabItem, { position: { x: e.clientX, y: e.clientY } }); };
    window.__ui003Ready = true;
  </script>
</body>
</html>`;

    const server = http.createServer(async (req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath === "/__test__/ui003.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      await serveHarnessStaticAsset(res, urlPath, {
        assetRoot,
        mimeTypes: MIME_TYPES,
        notFoundBody: "not found",
      });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const browser = await openIsolatedBrowserPage();

    try {
      const { cdp } = browser;
      const loadFresh = async () => {
        await cdp.navigateAndWaitLoad(`http://127.0.0.1:${port}/__test__/ui003.html`);
        assert.equal(await cdp.eval("window.__ui003Ready === true"), true, `UI-003 测试页应加载成功：${cdp.exceptions.join(" | ")}`);
      };
      const clickPoint = async (x, y, button = "left") => {
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 1 });
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 1 });
      };
      const pressKey = async (key, code, vk, text = "") => {
        await cdp.send("Input.dispatchKeyEvent", {
          type: text ? "keyDown" : "rawKeyDown",
          key,
          code,
          windowsVirtualKeyCode: vk,
          nativeVirtualKeyCode: vk,
          ...(text ? { text, unmodifiedText: text } : {}),
        });
        await cdp.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key,
          code,
          windowsVirtualKeyCode: vk,
          nativeVirtualKeyCode: vk,
        });
      };
      const centerOf = selector =>
        cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const b = el.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    })()`);
      const popupItemCenter = label =>
        cdp.eval(`(() => {
      const btn = [...document.querySelectorAll("#active-popup button")].find(n => n.textContent.includes(${JSON.stringify(label)}));
      const b = btn.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    })()`);
      const inspectMenu = () =>
        cdp.eval(`(() => {
      const m = document.getElementById("menu1");
      const sc = document.getElementById("sidebar-content");
      const cs = getComputedStyle(m);
      const mr = m.getBoundingClientRect();
      const sr = sc.getBoundingClientRect();
      const state = m.parentElement.querySelector(".thread-state");
      return {
        dialogOpen: !!document.querySelector("dialog[open]"),
        popupOpen: !!document.getElementById("active-popup"),
        activeId: document.activeElement?.id || document.activeElement?.tagName,
        modality: document.documentElement.dataset.inputModality || "",
        focusVisible: m.matches(":focus-visible"),
        focused: m.matches(":focus"),
        outlineStyle: cs.outlineStyle,
        outlineWidth: cs.outlineWidth,
        outlineOffset: cs.outlineOffset,
        menuOpacity: Number(cs.opacity),
        stateOpacity: Number(getComputedStyle(state).opacity),
        menuRight: Math.round(mr.right),
        scrollerClientRight: Math.round(sr.left + sc.clientWidth),
        outlineOuterRight: Math.round(mr.right + parseFloat(cs.outlineOffset) + parseFloat(cs.outlineWidth)),
      };
    })()`);
      const inspectEl = selector =>
        cdp.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const cs = getComputedStyle(el);
      return {
        activeId: document.activeElement?.id || document.activeElement?.tagName,
        modality: document.documentElement.dataset.inputModality || "",
        focused: el.matches(":focus"),
        outlineStyle: cs.outlineStyle,
        outlineWidth: cs.outlineWidth,
        outlineOffset: cs.outlineOffset,
        borderTopColor: cs.borderTopColor,
        opacity: Number(cs.opacity),
      };
    })()`);

      // 1) 鼠标点击“…” → 点选“删除会话” → 回车/Esc → 移开鼠标：绝不残留焦点边框或让“…”滞留可见
      await loadFresh();
      const menuCenter = await centerOf("#menu1");
      await clickPoint(menuCenter.x, menuCenter.y);
      const delPos1 = await popupItemCenter("删除会话");
      await clickPoint(delPos1.x, delPos1.y);
      await pressKey("Enter", "Enter", 13, "\r");
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 700 });
      await waitForCondition(
        cdp,
        `!document.querySelector("dialog[open]") && Number(getComputedStyle(document.getElementById("menu1")).opacity) === 0 && Number(getComputedStyle(document.querySelector("#row1 .thread-state")).opacity) === 1`,
      );
      const case1 = await inspectMenu();
      assert.equal(case1.dialogOpen, false);
      assert.equal(case1.focused, false, "鼠标点选删除后按回车，不得将焦点泄漏到“…”按钮");
      assert.equal(case1.outlineStyle, "none");
      assert.equal(case1.menuOpacity, 0, "移开鼠标后悬停菜单按钮应恢复隐藏");
      assert.equal(case1.stateOpacity, 1, "未读/状态图标应恢复可见");

      // 2) 鼠标左键点击“…” → 直接按 Esc → 移开鼠标：指针态下不得亮蓝框或滞留“…”
      await loadFresh();
      await clickPoint(menuCenter.x, menuCenter.y);
      await pressKey("Escape", "Escape", 27);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 700 });
      await waitForCondition(cdp, `!document.getElementById("active-popup") && Number(getComputedStyle(document.getElementById("menu1")).opacity) === 0`);
      const case2 = await inspectMenu();
      assert.equal(case2.popupOpen, false);
      assert.equal(case2.modality, "pointer");
      assert.equal(case2.outlineStyle, "none", "鼠标点开菜单后按 Esc 不得亮蓝框");
      assert.equal(case2.menuOpacity, 0, "移开鼠标后“…”必须隐藏，不得滞留");

      // 3) 鼠标右键会话行 / 文件树 / 右侧标签 → 按 Esc：不回焦锚点、不亮紫/蓝框
      await loadFresh();
      const rowPos = await cdp.eval(
        `(() => { const b = document.getElementById("row1").getBoundingClientRect(); return { x: b.left + 40, y: b.top + b.height / 2 }; })()`,
      );
      await clickPoint(rowPos.x, rowPos.y, "right");
      await pressKey("Escape", "Escape", 27);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 700 });
      await waitForCondition(cdp, `!document.getElementById("active-popup") && Number(getComputedStyle(document.getElementById("menu1")).opacity) === 0`);
      const case3Row = await inspectMenu();
      assert.equal(case3Row.focused, false);
      assert.equal(case3Row.menuOpacity, 0);

      const filePos = await centerOf("#file-tree-item");
      await clickPoint(filePos.x, filePos.y, "right");
      await pressKey("Escape", "Escape", 27);
      const case3File = await inspectEl("#file-tree-item");
      assert.equal(case3File.focused, false, "右键文件树按 Esc 不得回焦文件行");
      assert.equal(case3File.outlineStyle, "none");

      const tabPos = await centerOf("#reader-tab-item");
      await clickPoint(tabPos.x, tabPos.y, "right");
      await pressKey("Escape", "Escape", 27);
      const case3Tab = await inspectEl("#reader-tab-item");
      assert.equal(case3Tab.focused, false, "右键阅读标签按 Esc 不得回焦标签");
      assert.equal(case3Tab.outlineStyle, "none");

      const waitDialogClosed = () => waitForCondition(cdp, `!document.querySelector("dialog[open]")`, { timeoutMs: 1000 });

      // 4) 鼠标点普通次按钮 → 确认弹窗按回车：保留真实 DOM 回焦与原边框，不亮蓝框；紧接着按 Tab 顺序跳到下一按钮并亮 1px 内描边
      await loadFresh();
      const visConfirmPos = await centerOf("#vis-confirm-btn");
      await clickPoint(visConfirmPos.x, visConfirmPos.y);
      await pressKey("Enter", "Enter", 13, "\r");
      // 弹窗关闭遵循 DESIGN.md 99.4 播完 165ms 退场动效后再执行回焦，须等 dialog[open] 真正移除。
      await waitDialogClosed();
      const case4AfterEnter = await inspectEl("#vis-confirm-btn");
      assert.equal(case4AfterEnter.activeId, "vis-confirm-btn", "弹窗关闭须保留真实 DOM 回焦顺序（DESIGN.md 86）");
      assert.equal(case4AfterEnter.modality, "pointer");
      assert.equal(case4AfterEnter.outlineStyle, "none", "指针态弹窗回车后不得在原按钮亮蓝框");
      assert.notEqual(case4AfterEnter.borderTopColor, "rgba(0, 0, 0, 0)", "次按钮原边框不得因隐藏焦点框而变透明");
      await pressKey("Tab", "Tab", 9);
      const case4AfterTab = await inspectEl("#vis-form-btn");
      assert.equal(case4AfterTab.activeId, "vis-form-btn", "紧接着按 Tab 必须顺延到下一个按钮");
      assert.equal(case4AfterTab.modality, "keyboard");
      assert.equal(case4AfterTab.outlineStyle, "solid");
      assert.equal(case4AfterTab.outlineWidth, "1px");
      assert.equal(case4AfterTab.outlineOffset, "-1px");

      // 5) 鼠标点表单弹窗 → 输入框保持 1px 焦点框 → 打字回车提交 → 原触发按钮无蓝框且保留边框；图片预览按 Esc 无 2px 外蓝框
      await loadFresh();
      const visFormPos = await centerOf("#vis-form-btn");
      await clickPoint(visFormPos.x, visFormPos.y);
      const formInputFocus = await inspectEl("#vis-form-input");
      assert.equal(formInputFocus.outlineStyle, "solid", "文本输入框在 pointer 模态下必须保留 1px 焦点框");
      assert.equal(formInputFocus.outlineWidth, "1px");
      assert.equal(formInputFocus.outlineOffset, "-1px");
      await cdp.send("Input.insertText", { text: "新名称" });
      await pressKey("Enter", "Enter", 13, "\r");
      await waitDialogClosed();
      const case5AfterSubmit = await inspectEl("#vis-form-btn");
      assert.equal(case5AfterSubmit.modality, "pointer");
      assert.equal(case5AfterSubmit.outlineStyle, "none");
      assert.notEqual(case5AfterSubmit.borderTopColor, "rgba(0, 0, 0, 0)");

      const imgPos = await centerOf("#img-thumb-btn");
      await clickPoint(imgPos.x, imgPos.y);
      await pressKey("Escape", "Escape", 27);
      const case5Img = await inspectEl("#img-thumb-btn");
      assert.equal(case5Img.outlineStyle, "none", "鼠标点开图片预览按 Esc 不得在缩略图亮蓝框");

      // 6) 鼠标点消息「复制」与项目折叠标题后移开鼠标：悬停操作栏与项目“…”正常隐藏，不再滞留
      await loadFresh();
      const copyPos = await centerOf("#msg-copy-btn");
      await clickPoint(copyPos.x, copyPos.y);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 700 });
      await waitForCondition(cdp, `Number(getComputedStyle(document.querySelector(".user-message-action")).opacity) === 0`);
      const msgBarOpacity = await cdp.eval(`Number(getComputedStyle(document.querySelector(".user-message-action")).opacity)`);
      assert.equal(msgBarOpacity, 0, "鼠标点完消息复制移开后操作栏必须隐藏");

      const projPos = await centerOf("#proj-title");
      await clickPoint(projPos.x, projPos.y);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 700 });
      await waitForCondition(cdp, `Number(getComputedStyle(document.getElementById("proj-menu")).opacity) === 0`);
      const projMenuOpacity = await cdp.eval(`Number(getComputedStyle(document.getElementById("proj-menu")).opacity)`);
      assert.equal(projMenuOpacity, 0, "鼠标点完项目标题移开后项目“…”按钮必须隐藏");

      // 7) 键盘路径：鼠标点开“…”后按 ArrowDown 切入 keyboard，再按 Esc 移开鼠标 → “…”保持可见并显示无裁切 1px 内描边；
      //    以及纯键盘 Tab 全链路、文件树/标签 1px 内描边、实心圆 #send 2px 对比度外环
      await loadFresh();
      await clickPoint(menuCenter.x, menuCenter.y);
      await pressKey("ArrowDown", "ArrowDown", 40);
      await pressKey("Escape", "Escape", 27);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 700 });
      await waitForCondition(cdp, `document.querySelectorAll(".ui-popup").length === 0`);
      await waitTwoFrames(cdp);
      const case7ArrowEsc = await inspectMenu();
      assert.equal(case7ArrowEsc.activeId, "menu1");
      assert.equal(case7ArrowEsc.modality, "keyboard", "在弹层内按 ArrowDown 必须切入 keyboard 模态");
      assert.equal(case7ArrowEsc.menuOpacity, 1, "键盘模态聚焦“…”按钮时即使移开鼠标也必须保持可见");
      assert.equal(case7ArrowEsc.outlineStyle, "solid");
      assert.equal(case7ArrowEsc.outlineWidth, "1px");
      assert.equal(case7ArrowEsc.outlineOffset, "-1px");
      assert.ok(
        case7ArrowEsc.outlineOuterRight <= case7ArrowEsc.scrollerClientRight,
        `内描边右缘(${case7ArrowEsc.outlineOuterRight})不得超出侧栏滚动视口(${case7ArrowEsc.scrollerClientRight})被滚动条裁切`,
      );

      const keyboardStyles = await cdp.eval(`(() => {
      const read = id => {
        const el = document.getElementById(id);
        el.focus();
        const cs = getComputedStyle(el);
        return { style: cs.outlineStyle, width: cs.outlineWidth, offset: cs.outlineOffset };
      };
      return {
        send: read("send"),
        file: read("file-tree-item"),
        tab: read("reader-tab-item"),
        img: read("img-thumb-btn"),
      };
    })()`);
      assert.deepEqual(keyboardStyles.send, { style: "solid", width: "1px", offset: "2px" }, "实心圆 #send 保留 2px 外环保障对比度");
      assert.deepEqual(keyboardStyles.file, { style: "solid", width: "1px", offset: "-1px" }, "文件树键盘焦点统一 1px 内描边");
      assert.deepEqual(keyboardStyles.tab, { style: "solid", width: "1px", offset: "-1px" }, "阅读标签键盘焦点统一 1px 内描边");
      assert.deepEqual(keyboardStyles.img, { style: "solid", width: "1px", offset: "-1px" }, "图片触发器键盘焦点统一 1px 内描边");

      // 8) Select 鼠标选定仍正常更新值并回焦触发器，且不误挂焦点框；指针打开后按首字母跳转自动切入 keyboard 并亮 1px 内描边（第 1 轮 P1-6）
      await loadFresh();
      const selPos = await centerOf("#sel1");
      await clickPoint(selPos.x, selPos.y);
      const optBPos = await popupItemCenter("Beta 选项");
      await clickPoint(optBPos.x, optBPos.y);
      const selState = await inspectEl("#sel1");
      assert.equal(await cdp.eval(`document.getElementById("sel1").value`), "b");
      assert.equal(selState.activeId, "sel1");
      assert.equal(selState.outlineStyle, "none");

      await clickPoint(selPos.x, selPos.y);
      assert.equal(await cdp.eval(`document.documentElement.dataset.inputModality`), "pointer");
      await pressKey("a", "KeyA", 65, "a");
      const typeaheadState = await cdp.eval(`(() => {
      const active = document.activeElement;
      const cs = active ? getComputedStyle(active) : null;
      return {
        modality: document.documentElement.dataset.inputModality || "",
        text: active?.textContent?.trim() || "",
        outlineStyle: cs?.outlineStyle || "",
        outlineWidth: cs?.outlineWidth || "",
        outlineOffset: cs?.outlineOffset || "",
      };
    })()`);
      assert.equal(typeaheadState.modality, "keyboard", "指针打开菜单后首字母跳转须切入 keyboard 模态");
      assert.ok(typeaheadState.text.includes("Alpha"), "首字母 a 应聚焦 Alpha 选项");
      assert.equal(typeaheadState.outlineStyle, "solid");
      assert.equal(typeaheadState.outlineWidth, "1px");
      assert.equal(typeaheadState.outlineOffset, "-1px");
      await pressKey("Escape", "Escape", 27);

      // 9) 第 1 轮回归 P1-2：PC 端 Tab 聚焦 .thread-link 时不得提前显示“…”盖住 .thread-state，且 disabled 的“…”永不显示
      await loadFresh();
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 700 });
      await pressKey("Tab", "Tab", 9);
      await waitForCondition(cdp, `document.documentElement.dataset.inputModality === "keyboard"`);
      await waitTwoFrames(cdp);
      const case9Link = await inspectMenu();
      assert.equal(case9Link.modality, "keyboard");
      assert.equal(case9Link.menuOpacity, 0, "PC 端 Tab 仅落在 .thread-link 时不得提前显示“…”遮挡状态图标");
      assert.equal(case9Link.stateOpacity, 1, "PC 端 Tab 落在 .thread-link 时 .thread-state 应保持完整可见");
      const case9DisabledOpacity = await cdp.eval(`(() => {
      const m = document.getElementById("menu1");
      m.disabled = true;
      const op = Number(getComputedStyle(m).opacity);
      m.disabled = false;
      return op;
    })()`);
      assert.equal(case9DisabledOpacity, 0, "disabled 的行内菜单按钮在键盘模态下绝不得被显示");

      // 10) 第 1 轮回归 P1-7：pointer 模态聚焦 .permission-button / .appearance-screen .select-trigger 移开鼠标后不得滞留悬停背景
      await loadFresh();
      const restBg = await cdp.eval(`({
      perm: getComputedStyle(document.getElementById("perm-btn")).backgroundColor,
      appSel: getComputedStyle(document.getElementById("app-select-btn")).backgroundColor,
    })`);
      const permPos = await centerOf("#perm-btn");
      await clickPoint(permPos.x, permPos.y);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 700 });
      await waitForCondition(cdp, `getComputedStyle(document.getElementById("perm-btn")).backgroundColor === ${JSON.stringify(restBg.perm)}`);
      const permAfter = await cdp.eval(`({
      focused: document.activeElement?.id === "perm-btn",
      bg: getComputedStyle(document.getElementById("perm-btn")).backgroundColor,
      outline: getComputedStyle(document.getElementById("perm-btn")).outlineStyle,
    })`);
      assert.equal(permAfter.focused, true);
      assert.equal(permAfter.outline, "none");
      assert.equal(permAfter.bg, restBg.perm, "pointer 模态点击权限按钮移开后不得滞留 :focus-visible 悬停背景");

      const appSelPos = await centerOf("#app-select-btn");
      await clickPoint(appSelPos.x, appSelPos.y);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 700 });
      await waitForCondition(cdp, `getComputedStyle(document.getElementById("app-select-btn")).backgroundColor === ${JSON.stringify(restBg.appSel)}`);
      const appSelAfter = await cdp.eval(`({
      focused: document.activeElement?.id === "app-select-btn",
      bg: getComputedStyle(document.getElementById("app-select-btn")).backgroundColor,
      outline: getComputedStyle(document.getElementById("app-select-btn")).outlineStyle,
    })`);
      assert.equal(appSelAfter.focused, true);
      assert.equal(appSelAfter.outline, "none");
      assert.equal(appSelAfter.bg, restBg.appSel, "pointer 模态点击外观下拉触发器移开后不得滞留悬停背景");

      // 11) 第 1 轮回归 P2-1：DateTime icon 模式点击图标打开再 Esc，pointer 模态整框不得滞留蓝框；点击文本输入区则保留 1px 内描边
      await loadFresh();
      const dtIconPos = await centerOf("#dt1 .ui-datetime-icon-btn");
      await clickPoint(dtIconPos.x, dtIconPos.y);
      assert.equal(await cdp.eval(`!!document.querySelector(".ui-datetime-popover")`), true, "点击 DateTime 图标按钮应展开浮层");
      await pressKey("Escape", "Escape", 27);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 700 });
      await waitForCondition(cdp, `document.querySelectorAll(".ui-datetime-popover").length === 0`);
      const dtAfterEsc = await cdp.eval(`(() => {
      const box = document.getElementById("dt1");
      const iconBtn = box.querySelector(".ui-datetime-icon-btn");
      return {
        modality: document.documentElement.dataset.inputModality || "",
        popoverOpen: !!document.querySelector(".ui-datetime-popover:not(.ui-menu-closing)"),
        iconFocused: document.activeElement === iconBtn,
        iconOutline: getComputedStyle(iconBtn).outlineStyle,
        boxOutline: getComputedStyle(box).outlineStyle,
      };
    })()`);
      assert.equal(dtAfterEsc.popoverOpen, false, "按 Esc 应关闭 DateTime 浮层");
      assert.equal(dtAfterEsc.modality, "pointer");
      assert.equal(dtAfterEsc.iconFocused, true, "DateTime icon 模式 Esc 关闭应回焦日历图标按钮");
      assert.equal(dtAfterEsc.iconOutline, "none");
      assert.equal(dtAfterEsc.boxOutline, "none", "pointer 模态仅图标按钮持焦时 DateTime 整框不得滞留蓝框");

      const dtInputPos = await centerOf("#dt1 .ui-datetime-input");
      await clickPoint(dtInputPos.x, dtInputPos.y);
      const dtAfterInputClick = await inspectEl("#dt1");
      assert.equal(dtAfterInputClick.modality, "pointer");
      assert.equal(await cdp.eval(`document.getElementById("dt1").dataset.inputFocused`), "true");
      assert.equal(dtAfterInputClick.outlineStyle, "solid", "点击 DateTime 文本输入区在 pointer 模态下必须保留 1px 焦点框");
      assert.equal(dtAfterInputClick.outlineWidth, "1px");
      assert.equal(dtAfterInputClick.outlineOffset, "-1px");

      // 12) 第 2 轮回归 P1-3 / P2-1 / P2-2 / P2-4：
      //     - 键盘 contextmenu (0,0) 打开图片菜单自动聚焦首项；
      //     - 普通 aria-expanded="true" 折叠按钮在 pointer 模态不误亮蓝框；
      //     - .ui-input-action-wrap 点击后置按钮不滞留蓝框、点击输入区保留 1px 内描边、键盘 Tab 到后置按钮消除双层套框；
      //     - summary 与 a 在键盘模态均采用 1px 内描边，指针模态无蓝框。
      await loadFresh();
      // P1-3: 键盘无坐标 contextmenu 自动聚焦“复制图片”
      const mediaMenuFocused = await cdp.eval(`(() => {
      const btn = document.getElementById("img-thumb-btn");
      btn.focus();
      btn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 0, clientY: 0 }));
      return {
        popupOpen: !!document.getElementById("active-popup"),
        activeText: document.activeElement?.textContent?.trim() || "",
      };
    })()`);
      assert.equal(mediaMenuFocused.popupOpen, true);
      assert.ok(mediaMenuFocused.activeText.includes("复制图片"), "键盘触发图片右键菜单必须自动聚焦“复制图片”菜单项");
      await pressKey("Escape", "Escape", 27);

      // P2-1: 常驻 aria-expanded="true" 折叠标题在 pointer 模态下按 Enter 不亮焦点蓝框
      const projExpandedPos = await centerOf("#proj-title");
      await clickPoint(projExpandedPos.x, projExpandedPos.y);
      await pressKey("Enter", "Enter", 13, "\r");
      const projExpandedState = await inspectEl("#proj-title");
      assert.equal(projExpandedState.modality, "pointer");
      assert.equal(projExpandedState.outlineStyle, "none", "非下拉触发器的 aria-expanded=true 按钮在 pointer 模态下不得亮焦点框");

      // P2-2: .ui-input-action-wrap 指针点击后置按钮不滞留蓝框，点击输入区亮 1px 内描边，键盘 Tab 后置按钮无双层套框
      const actionBtnPos = await centerOf("#action-copy-btn");
      await clickPoint(actionBtnPos.x, actionBtnPos.y);
      const wrapAfterBtnClick = await inspectEl("#action-wrap-1");
      assert.equal(wrapAfterBtnClick.modality, "pointer");
      assert.equal(wrapAfterBtnClick.outlineStyle, "none", "pointer 模态点击复合输入框后置按钮不得令整框滞留蓝框");
      const actionFieldPos = await centerOf("#action-field-1");
      await clickPoint(actionFieldPos.x, actionFieldPos.y);
      const wrapAfterFieldClick = await inspectEl("#action-wrap-1");
      assert.equal(wrapAfterFieldClick.outlineStyle, "solid", "点击复合输入框文本区在 pointer 模态下必须保留 1px 内描边");
      assert.equal(wrapAfterFieldClick.outlineWidth, "1px");
      assert.equal(wrapAfterFieldClick.outlineOffset, "-1px");
      await pressKey("Tab", "Tab", 9);
      const wrapAndBtnKeyboard = await cdp.eval(`(() => {
      const wrap = document.getElementById("action-wrap-1");
      const btn = document.getElementById("action-copy-btn");
      return {
        modality: document.documentElement.dataset.inputModality || "",
        btnFocused: document.activeElement === btn,
        wrapOutline: getComputedStyle(wrap).outlineStyle,
        wrapWidth: getComputedStyle(wrap).outlineWidth,
        wrapOffset: getComputedStyle(wrap).outlineOffset,
        btnOutline: getComputedStyle(btn).outlineStyle,
      };
    })()`);
      assert.equal(wrapAndBtnKeyboard.modality, "keyboard");
      assert.equal(wrapAndBtnKeyboard.btnFocused, true);
      assert.equal(wrapAndBtnKeyboard.wrapOutline, "solid");
      assert.equal(wrapAndBtnKeyboard.wrapWidth, "1px");
      assert.equal(wrapAndBtnKeyboard.wrapOffset, "-1px");
      assert.equal(wrapAndBtnKeyboard.btnOutline, "none", "键盘 Tab 聚焦复合输入框后置按钮不得出现双层套框");

      // P2-4: summary 与 a 键盘模态统一 1px 内描边
      const summaryLinkStyles = await cdp.eval(`(() => {
      const read = id => {
        const el = document.getElementById(id);
        el.focus();
        const cs = getComputedStyle(el);
        return { style: cs.outlineStyle, width: cs.outlineWidth, offset: cs.outlineOffset };
      };
      return {
        summary: read("test-summary"),
        link: read("test-link"),
        codeScroll: read("code-scroll"),
        headingNegTab: read("settings-heading"),
      };
    })()`);
      assert.deepEqual(summaryLinkStyles.summary, { style: "solid", width: "1px", offset: "-1px" }, "summary 键盘焦点必须采用 1px 内描边");
      assert.deepEqual(summaryLinkStyles.link, { style: "solid", width: "1px", offset: "-1px" }, "a 链接键盘焦点必须采用 1px 内描边");
      assert.deepEqual(summaryLinkStyles.codeScroll, { style: "solid", width: "1px", offset: "-1px" }, "tabindex=0 可滚动区域键盘焦点必须采用 1px 内描边");
      assert.equal(summaryLinkStyles.headingNegTab.style, "none", "程序聚焦的非交互 tabindex=-1 语义标题在键盘模态不得亮出边框（第 3 轮 #3）");

      // 13) 第 3 轮回归 #2 与 #4：
      //     - 设置页 .appearance-screen 内的 .ui-input-action-btn 在键盘 Tab 聚焦时不出现双层套框；
      //     - 输入框键盘 Shift+F10 / ContextMenu（(0,0)）打开编辑菜单后按 Esc 必须回焦输入框而非跌落 body。
      await loadFresh();
      await cdp.eval(`document.getElementById("settings-key-field").focus()`);
      await pressKey("Tab", "Tab", 9);
      const settingsActionState = await cdp.eval(`(() => {
      const wrap = document.getElementById("settings-action-wrap");
      const btn = document.getElementById("settings-eye-btn");
      return {
        modality: document.documentElement.dataset.inputModality || "",
        btnFocused: document.activeElement === btn,
        wrapOutline: getComputedStyle(wrap).outlineStyle,
        wrapWidth: getComputedStyle(wrap).outlineWidth,
        wrapOffset: getComputedStyle(wrap).outlineOffset,
        btnOutline: getComputedStyle(btn).outlineStyle,
      };
    })()`);
      assert.equal(settingsActionState.modality, "keyboard");
      assert.equal(settingsActionState.btnFocused, true);
      assert.equal(settingsActionState.wrapOutline, "solid");
      assert.equal(settingsActionState.wrapWidth, "1px");
      assert.equal(settingsActionState.wrapOffset, "-1px");
      assert.equal(settingsActionState.btnOutline, "none", "设置页复合输入框后置按钮键盘聚焦不得再现双层套框（第 3 轮 #2）");

      const ctxInputOpened = await cdp.eval(`(() => {
      const input = document.getElementById("ctx-text-input");
      input.focus();
      input.setSelectionRange(0, 5);
      // 模拟真实 Chromium/WebView2 Shift+F10 派发的非零中心坐标 PointerEvent（button=-1, pointerType="", pointerId=-1）
      input.dispatchEvent(new PointerEvent("contextmenu", {
        bubbles: true, cancelable: true, clientX: 200, clientY: 160, button: -1, pointerType: "", pointerId: -1
      }));
      return {
        popupOpen: !!document.getElementById("active-popup"),
        activeInPopup: !!document.getElementById("active-popup")?.contains(document.activeElement),
      };
    })()`);
      assert.equal(ctxInputOpened.popupOpen, true);
      assert.equal(ctxInputOpened.activeInPopup, true, "真实 Chromium 非零坐标键盘 contextmenu（button=-1）打开输入框菜单应自动聚焦菜单项");
      await pressKey("Escape", "Escape", 27);
      const ctxAfterEsc = await cdp.eval(`({
      popupOpen: !!document.getElementById("active-popup"),
      activeId: document.activeElement?.id || document.activeElement?.tagName,
    })`);
      assert.equal(ctxAfterEsc.popupOpen, false);
      assert.equal(ctxAfterEsc.activeId, "ctx-text-input", "键盘打开输入框右键菜单按 Esc 须回焦原输入框（第 3 轮 #4 + 终审 #1）");

      // 同步验证图片右键菜单面对真实 Chromium button=-1 非零坐标 PointerEvent 亦自动聚焦首项并按 Esc 回焦
      const mediaNonZeroKey = await cdp.eval(`(() => {
      const btn = document.getElementById("img-thumb-btn");
      btn.focus();
      btn.dispatchEvent(new PointerEvent("contextmenu", {
        bubbles: true, cancelable: true, clientX: 220, clientY: 140, button: -1, pointerType: "", pointerId: -1
      }));
      return {
        popupOpen: !!document.getElementById("active-popup"),
        activeText: document.activeElement?.textContent?.trim() || "",
      };
    })()`);
      assert.equal(mediaNonZeroKey.popupOpen, true);
      assert.ok(mediaNonZeroKey.activeText.includes("复制图片"), "真实 Chromium 非零坐标键盘 contextmenu 打开图片菜单必须自动聚焦“复制图片”");
      await pressKey("Escape", "Escape", 27);
      assert.equal(await cdp.eval(`document.activeElement?.id`), "img-thumb-btn", "键盘打开图片菜单按 Esc 须回焦图片触发器");

      assert.equal(cdp.exceptions.length, 0, `UI-003 真实浏览器回归不得出现未捕获异常：${cdp.exceptions.join(" | ")}`);
    } finally {
      await browser.close();
      await new Promise(resolve => server.close(resolve));
    }
  });

  test("真实浏览器验证：全局滚动条配色对齐 Codex App，会话栏滚动条位于右侧边距且不占用内容宽度", async t => {
    if (!sharedBrowser) {
      t.skip("本机未检测到 Chromium/Chrome/Edge，跳过滚动条真实浏览器验证");
      return;
    }

    const html = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8">
  <title>Sidebar Scrollbar Geometry & Color Test</title>
  <link rel="stylesheet" href="/style.css">
  <style>
    html, body { margin: 0; height: 100%; }
  </style>
</head>
<body>
  <div class="workspace" style="height:360px">
    <aside id="session-sidebar" class="sidebar">
      <div class="sidebar-header"><strong class="sidebar-brand"><span>Elves</span></strong></div>
      <div class="sidebar-action"><button id="new-chat" class="new-chat" type="button">+ 新建会话</button></div>
      <div id="sidebar-content" class="sidebar-content">
        <div class="thread-row selected" id="row-1">
          <button type="button" class="thread-link"><span class="thread-copy"><span class="thread-label">测试会话标题</span></span></button>
        </div>
        <div id="filler" style="height:800px"></div>
      </div>
    </aside>
    <main class="conversation">
      <div id="messages" class="messages"><div style="height:800px"></div></div>
    </main>
  </div>
  <script type="module">
    import { appearanceThemeColors } from "/features/appearance/theme.js";
    const root = document.documentElement;
    const colors = appearanceThemeColors("dark", { background: "#171717", foreground: "#ededed", accent: "#ededed", contrast: 60 });
    for (const [k, v] of Object.entries(colors)) root.style.setProperty("--" + k, v);
    const sc = document.getElementById("sidebar-content");
    const aside = document.getElementById("session-sidebar");
    const sync = () => {
      if (aside.offsetWidth > 0 && sc.offsetWidth > 0) {
        const next = Math.max(0, Math.round(sc.offsetWidth - sc.clientWidth)) + "px";
        if (sc.style.getPropertyValue("--sidebar-scrollbar-width") !== next) {
          sc.style.setProperty("--sidebar-scrollbar-width", next);
        }
      }
    };
    window.__syncSidebarScrollbar = sync;
    sync();
    window.__scrollbarReady = true;
  </script>
</body>
</html>`;

    const server = http.createServer(async (req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath === "/__test__/scrollbar.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      await serveHarnessStaticAsset(res, urlPath, {
        assetRoot,
        mimeTypes: MIME_TYPES,
        notFoundBody: "not found",
      });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const browser = await openIsolatedBrowserPage();
    try {
      const { cdp } = browser;
      await cdp.navigateAndWaitLoad(`http://127.0.0.1:${port}/__test__/scrollbar.html`);
      assert.equal(await cdp.eval("window.__scrollbarReady === true"), true, `滚动条测试页应加载成功：${cdp.exceptions.join(" | ")}`);
      await cdp.eval(`window.__syncSidebarScrollbar?.()`);

      const overflowMetrics = await cdp.eval(`(() => {
      const aside = document.getElementById("session-sidebar");
      const action = document.querySelector(".sidebar-action");
      const sc = document.getElementById("sidebar-content");
      const row = document.getElementById("row-1");
      const msgs = document.getElementById("messages");
      const asideBox = aside.getBoundingClientRect();
      const actionBox = action.getBoundingClientRect();
      const scBox = sc.getBoundingClientRect();
      const rowBox = row.getBoundingClientRect();
      const rootStyle = getComputedStyle(document.documentElement);
      const scStyle = getComputedStyle(sc);
      const msgsStyle = getComputedStyle(msgs);
      return {
        asideInnerRight: asideBox.right - parseFloat(getComputedStyle(aside).borderRightWidth || "0"),
        actionLeft: actionBox.left,
        actionRight: actionBox.right,
        actionWidth: actionBox.width,
        scRight: scBox.right,
        scOffsetWidth: sc.offsetWidth,
        scClientWidth: sc.clientWidth,
        scrollbarWidth: sc.offsetWidth - sc.clientWidth,
        rowLeft: rowBox.left,
        rowRight: rowBox.right,
        rowWidth: rowBox.width,
        line: rootStyle.getPropertyValue("--line").trim(),
        lineHeavy: rootStyle.getPropertyValue("--line-heavy").trim(),
        scScrollbarColor: scStyle.scrollbarColor,
        msgsScrollbarColor: msgsStyle.scrollbarColor,
      };
    })()`);

      assert.ok(
        Math.abs(overflowMetrics.scRight - overflowMetrics.asideInnerRight) <= 1,
        `滚动容器右缘(${overflowMetrics.scRight})应贴合侧栏右内边界(${overflowMetrics.asideInnerRight})以将滚动条放入右侧边距`,
      );
      assert.ok(
        Math.abs(overflowMetrics.rowRight - overflowMetrics.actionRight) <= 1,
        `溢出时会话行右缘(${overflowMetrics.rowRight})应与顶部按钮右缘(${overflowMetrics.actionRight})对齐，不得被滚动条挤压`,
      );
      assert.ok(
        Math.abs(overflowMetrics.rowWidth - overflowMetrics.actionWidth) <= 1,
        `溢出时会话行宽(${overflowMetrics.rowWidth})应等于内容区宽(${overflowMetrics.actionWidth})`,
      );

      // 取消溢出后对比行宽，验证显隐滚动条零横向跳动
      const nonOverflowRowWidth = await cdp.eval(`(() => {
      document.getElementById("filler").style.height = "10px";
      window.__syncSidebarScrollbar?.();
      return document.getElementById("row-1").getBoundingClientRect().width;
    })()`);
      assert.ok(
        Math.abs(nonOverflowRowWidth - overflowMetrics.rowWidth) <= 1,
        `非溢出态(${nonOverflowRowWidth})与溢出态(${overflowMetrics.rowWidth})会话行宽应保持一致，禁止横向跳动`,
      );
      await cdp.eval(`document.getElementById("filler").style.height = "800px"; window.__syncSidebarScrollbar?.();`);

      // 验证全系统统一滚动条配色：默认态为 --line，悬停主会话区不污染会话栏，悬停会话栏切换为 --line-heavy
      assert.ok(
        overflowMetrics.scScrollbarColor.includes(overflowMetrics.line),
        `默认态会话栏 scrollbar-color(${overflowMetrics.scScrollbarColor}) 应使用 --line(${overflowMetrics.line})`,
      );
      assert.ok(
        overflowMetrics.msgsScrollbarColor.includes(overflowMetrics.line),
        `默认态正文区 scrollbar-color(${overflowMetrics.msgsScrollbarColor}) 应统一使用 --line(${overflowMetrics.line})`,
      );

      const hoverMsgs = await cdp.eval(`(() => {
      const box = document.getElementById("messages").getBoundingClientRect();
      return { x: Math.round(box.left + 40), y: Math.round(box.top + 40) };
    })()`);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: hoverMsgs.x, y: hoverMsgs.y });
      const afterHoverMsgs = await cdp.eval(`({
      msgs: getComputedStyle(document.getElementById("messages")).scrollbarColor,
      sidebar: getComputedStyle(document.getElementById("sidebar-content")).scrollbarColor,
    })`);
      assert.ok(
        afterHoverMsgs.msgs.includes(overflowMetrics.lineHeavy),
        `悬停正文区后其 scrollbar-color(${afterHoverMsgs.msgs}) 应切换为 --line-heavy(${overflowMetrics.lineHeavy})`,
      );
      assert.ok(
        afterHoverMsgs.sidebar.includes(overflowMetrics.line),
        `悬停正文区时未悬停的会话栏 scrollbar-color(${afterHoverMsgs.sidebar}) 必须保持 --line(${overflowMetrics.line})，不得误继承祖先 hover`,
      );

      const hoverSidebar = await cdp.eval(`(() => {
      const box = document.getElementById("sidebar-content").getBoundingClientRect();
      return { x: Math.round(box.left + 40), y: Math.round(box.top + 40) };
    })()`);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: hoverSidebar.x, y: hoverSidebar.y });
      const afterHoverSidebar = await cdp.eval(`({
      msgs: getComputedStyle(document.getElementById("messages")).scrollbarColor,
      sidebar: getComputedStyle(document.getElementById("sidebar-content")).scrollbarColor,
    })`);
      assert.ok(
        afterHoverSidebar.sidebar.includes(overflowMetrics.lineHeavy),
        `悬停会话栏后其 scrollbar-color(${afterHoverSidebar.sidebar}) 应切换为 --line-heavy(${overflowMetrics.lineHeavy})`,
      );
      assert.ok(
        afterHoverSidebar.msgs.includes(overflowMetrics.line),
        `鼠标移出会话正文后其 scrollbar-color(${afterHoverSidebar.msgs}) 应恢复默认 --line(${overflowMetrics.line})`,
      );

      // 验证桌面折叠态下不误覆盖已测得的 --sidebar-scrollbar-width
      const collapsedCheck = await cdp.eval(`(() => {
      const ws = document.querySelector(".workspace");
      const sc = document.getElementById("sidebar-content");
      const aside = document.getElementById("session-sidebar");
      const before = sc.style.getPropertyValue("--sidebar-scrollbar-width");
      ws.classList.add("sidebar-collapsed");
      const collapsedAsideWidth = aside.offsetWidth;
      window.__syncSidebarScrollbar?.();
      const after = sc.style.getPropertyValue("--sidebar-scrollbar-width");
      ws.classList.remove("sidebar-collapsed");
      return { before, after, collapsedAsideWidth };
    })()`);
      assert.equal(collapsedCheck.collapsedAsideWidth, 0, "折叠态外层 .sidebar offsetWidth 应为 0");
      assert.equal(collapsedCheck.after, collapsedCheck.before, "折叠态不得误改写已测得的 --sidebar-scrollbar-width");

      // 验证纯 CSS 级联回退（清除内联 --line-heavy）：OS 深色+手动浅色须保持浅色重边框，OS 浅色+手动深色须切为深色重边框，高对比度回退系统色
      await cdp.eval(`document.documentElement.style.removeProperty("--line-heavy");`);
      await cdp.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "dark" },
          { name: "prefers-contrast", value: "no-preference" },
        ],
      });
      const darkOsLightTheme = await cdp.eval(`(() => {
      document.documentElement.dataset.theme = "light";
      return getComputedStyle(document.documentElement).getPropertyValue("--line-heavy").trim();
    })()`);
      assert.match(
        darkOsLightTheme,
        /^rgba\(31, 31, 31, 0\.11[78]\)$/,
        `系统深色 + 手动 data-theme=light 且无内联 --line-heavy 时必须回落浅色重边框，不得被深色媒体查询覆盖，实际=${darkOsLightTheme}`,
      );

      await cdp.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-contrast", value: "no-preference" },
        ],
      });
      const lightOsDarkTheme = await cdp.eval(`(() => {
      document.documentElement.dataset.theme = "dark";
      return getComputedStyle(document.documentElement).getPropertyValue("--line-heavy").trim();
    })()`);
      assert.match(
        lightOsDarkTheme,
        /^rgba\(237, 237, 237, 0\.15[67]\)$/,
        `系统浅色 + 手动 data-theme=dark 且无内联 --line-heavy 时必须回落深色重边框，实际=${lightOsDarkTheme}`,
      );

      await cdp.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "dark" },
          { name: "prefers-contrast", value: "more" },
        ],
      });
      const highContrastColor = await cdp.eval(`getComputedStyle(document.getElementById("sidebar-content")).scrollbarColor`);
      assert.ok(
        !highContrastColor.includes("rgba(0, 0, 0, 0)") && !highContrastColor.includes("transparent"),
        `prefers-contrast:more 下 scrollbar-color(${highContrastColor}) 应回退系统高对比度颜色而非透明轨道`,
      );

      assert.equal(cdp.exceptions.length, 0, `滚动条验证不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
    } finally {
      await browser.close();
      await new Promise(resolve => server.close(resolve));
    }
  });

  test("真实浏览器验证：主内容区独占缺省效果按 4:6 视觉重心定位、矮视口不裁切且非空态仍贴顶", async t => {
    if (!sharedBrowser) {
      t.skip("本机未检测到 Chromium/Chrome/Edge，跳过缺省定位真实浏览器验证");
      return;
    }

    // ARCH-007：直接读取独立公共组件共享样式文件，不再从 style.css 做注释正则切片。
    const [managerStylesCss, extractedSharedCss] = await Promise.all([
      readFile(path.join(repoRoot, "apps/elves-management/src/styles.css"), "utf8"),
      readFile(path.join(repoRoot, "assets/harness/styles/shared-ui.css"), "utf8"),
    ]);

    const harnessHtml = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8">
  <title>Empty State 4:6 Positioning Test</title>
  <link rel="stylesheet" href="/style.css">
  <style>
    html, body { margin: 0; height: 100%; }
    .stage-box { position: relative; width: 100%; height: 900px; overflow: hidden; }
  </style>
</head>
<body>
  <section id="conv-host" class="stage-box">
    <div class="workspace" style="height:100%">
      <aside class="sidebar"></aside>
      <main class="conversation">
        <div class="messages-shell">
          <div id="messages" class="messages"></div>
        </div>
      </main>
    </div>
  </section>

  <section id="sched-host" class="stage-box">
    <div class="remote-shell" style="height:100%">
      <nav class="main-navigation"></nav>
      <section class="scheduled-workspace">
        <div class="scheduled-list-view">
          <header class="scheduled-heading">
            <div class="scheduled-title-group">
              <div class="scheduled-title"><h1>定时任务</h1></div>
              <p class="scheduled-summary">本机时区 Asia/Shanghai</p>
            </div>
          </header>
          <div id="sched-list-host" class="ui-revalidating-host scheduled-list-host">
            <section id="sched-list" class="scheduled-list ui-revalidating-body ui-state-stage">
              <div id="sched-empty" class="ui-state-block ui-state-block--empty scheduled-empty">
                <div class="ui-state-main"><span class="ui-state-icon"></span><div class="ui-state-copy"><strong class="ui-state-title">暂无定时任务</strong><p class="ui-state-desc">创建一个定时任务。</p></div></div>
              </div>
            </section>
          </div>
        </div>
      </section>
    </div>
  </section>

  <section id="file-host" class="stage-box" style="display:flex;flex-direction:column">
    <div id="file-content" class="session-files-content session-files-unavailable-content" style="flex:1;min-height:0">
      <div id="file-unavailable" class="file-unavailable-preview">
        <div id="file-icon" class="file-unavailable-icon"></div>
        <div id="file-copy" class="file-unavailable-copy"><h2>暂不支持预览</h2><p>请使用对应应用打开。</p></div>
      </div>
    </div>
  </section>

  <section id="reader-host" class="stage-box" style="display:flex;flex-direction:column">
    <div id="reader-empty" class="workspace-reader-empty"><span id="reader-empty-text">暂无打开的标签页</span></div>
  </section>

  <section id="init-host" class="stage-box">
    <main id="init-loading" class="initial-loading" style="min-height:100%">
      <p id="init-status">正在加载工作区…</p>
    </main>
  </section>

  <script type="module">
    import { createStateBlock, syncExclusiveEmptyStage } from "/ui/state-block.js";
    window.__createStateBlock = createStateBlock;
    window.__syncMessagesEmptyState = syncExclusiveEmptyStage;
    window.__emptyStageReady = true;
  </script>
</body>
</html>`;

    const managerHtml = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8">
  <title>Manager Empty State 4:6 Test</title>
  <link rel="stylesheet" href="/manager-styles.css">
  <link rel="stylesheet" href="/manager-shared.css">
  <style>
    html, body { margin: 0; height: 100%; display: flex; flex-direction: column; }
  </style>
</head>
<body>
  <section id="manager-screen" class="screen ui-state-stage" style="height:800px">
    <div id="manager-state" class="ui-state-block ui-state-block--loading">
      <div class="ui-state-main"><span class="ui-state-spinner-slot"><span class="ui-spinner"></span></span><div class="ui-state-copy"><strong class="ui-state-title">正在读取本地配置…</strong></div></div>
    </div>
  </section>
</body>
</html>`;

    const server = http.createServer(async (req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath === "/" || urlPath === "/test.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(harnessHtml);
        return;
      }
      if (urlPath === "/manager.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(managerHtml);
        return;
      }
      if (urlPath === "/manager-styles.css") {
        res.writeHead(200, { "content-type": "text/css; charset=utf-8" });
        res.end(managerStylesCss);
        return;
      }
      if (urlPath === "/manager-shared.css") {
        res.writeHead(200, { "content-type": "text/css; charset=utf-8" });
        res.end(extractedSharedCss);
        return;
      }
      await serveHarnessStaticAsset(res, urlPath, { assetRoot });
    });

    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const browser = await openIsolatedBrowserPage();
    const { cdp } = browser;

    const assertRatio46 = (label, metrics) => {
      assert.ok(metrics.totalSpace > 100, `${label}: 容器应存在足够纵向留白，实际=${JSON.stringify(metrics)}`);
      assert.ok(
        metrics.ratio >= 0.36 && metrics.ratio <= 0.44,
        `${label}: 上下留白比例应约为 4:6 (0.40±0.04)，实际 ratio=${metrics.ratio.toFixed(3)} (${JSON.stringify(metrics)})`,
      );
    };

    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 1280,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.navigateAndWaitLoad(`${baseUrl}/test.html`);
      assert.equal(await cdp.eval(`window.__emptyStageReady === true`), true, `缺省定位测试页应加载成功：${cdp.exceptions.join(" | ")}`);

      // 1. 会话区 .messages：欢迎页、空会话、default State Block 均进入 4:6；骨架屏与消息轮次贴顶
      const convResults = await cdp.eval(`(() => {
      const msgs = document.getElementById("messages");
      const measure = (child) => {
        const pr = msgs.getBoundingClientRect();
        const cr = child.getBoundingClientRect();
        const topSpace = cr.top - pr.top;
        const bottomSpace = pr.bottom - cr.bottom;
        const totalSpace = topSpace + bottomSpace;
        return {
          hasStage: msgs.classList.contains("ui-state-stage"),
          topSpace, bottomSpace, totalSpace,
          ratio: totalSpace > 0 ? topSpace / totalSpace : 0,
        };
      };

      const welcome = document.createElement("div");
      welcome.className = "welcome";
      welcome.innerHTML = "<h1>继续本机的工作</h1><p>选择左侧会话，发送会话。</p><small>说明</small>";
      msgs.replaceChildren(welcome);
      window.__syncMessagesEmptyState(msgs);
      const welcomeMetrics = measure(welcome);

      const emptyConv = document.createElement("div");
      emptyConv.className = "empty-conversation";
      emptyConv.textContent = "此会话暂无消息。";
      msgs.replaceChildren(emptyConv);
      window.__syncMessagesEmptyState(msgs);
      const emptyMetrics = measure(emptyConv);

      const errorBlock = document.createElement("div");
      errorBlock.className = "ui-state-block ui-state-block--error";
      errorBlock.innerHTML = '<div class="ui-state-main"><span class="ui-state-icon"></span><div class="ui-state-copy"><strong class="ui-state-title">最新消息加载失败</strong><p class="ui-state-desc">网络中断</p></div></div>';
      msgs.replaceChildren(errorBlock);
      window.__syncMessagesEmptyState(msgs);
      const errorMetrics = measure(errorBlock);

      const skel = document.createElement("div");
      skel.className = "conversation-pane-skeleton";
      skel.innerHTML = '<div style="height:80px"></div>';
      msgs.replaceChildren(skel);
      window.__syncMessagesEmptyState(msgs);
      const skelMetrics = measure(skel);

      const turn = document.createElement("section");
      turn.className = "turn";
      turn.innerHTML = '<div style="height:80px"></div>';
      msgs.replaceChildren(turn);
      window.__syncMessagesEmptyState(msgs);
      const turnMetrics = measure(turn);

      // 矮视口下验证不裁切顶部且可滚动
      const convHost = document.getElementById("conv-host");
      convHost.style.height = "160px";
      msgs.replaceChildren(errorBlock);
      window.__syncMessagesEmptyState(msgs);
      const prShort = msgs.getBoundingClientRect();
      const crShort = errorBlock.getBoundingClientRect();
      const shortMetrics = {
        topClipped: crShort.top < prShort.top,
        scrollHeight: msgs.scrollHeight,
        clientHeight: msgs.clientHeight,
      };
      convHost.style.height = "900px";

      return { welcomeMetrics, emptyMetrics, errorMetrics, skelMetrics, turnMetrics, shortMetrics };
    })()`);

      assert.equal(convResults.welcomeMetrics.hasStage, true);
      assertRatio46("会话欢迎页 .welcome", convResults.welcomeMetrics);
      assert.equal(convResults.emptyMetrics.hasStage, true);
      assertRatio46("空会话 .empty-conversation", convResults.emptyMetrics);
      assert.equal(convResults.errorMetrics.hasStage, true);
      assertRatio46("会话历史错误 State Block", convResults.errorMetrics);

      assert.equal(convResults.skelMetrics.hasStage, false, "会话骨架屏不应启用 .ui-state-stage");
      assert.ok(convResults.skelMetrics.topSpace <= 34, `会话骨架屏应保持顶部起排，实际 topSpace=${convResults.skelMetrics.topSpace}`);
      assert.equal(convResults.turnMetrics.hasStage, false, "正常会话轮次不应启用 .ui-state-stage");
      assert.ok(convResults.turnMetrics.topSpace <= 34, `正常会话轮次应保持顶部起排，实际 topSpace=${convResults.turnMetrics.topSpace}`);
      assert.equal(convResults.shortMetrics.topClipped, false, "矮视口下会话缺省块不得被顶部裁切");
      assert.ok(convResults.shortMetrics.scrollHeight >= convResults.shortMetrics.clientHeight);

      // 2. 定时任务空态、文件不可预览、阅读器空标签、启动加载页
      const otherResults = await cdp.eval(`(() => {
      const ratioOf = (container, firstEl, lastEl = firstEl) => {
        const pr = container.getBoundingClientRect();
        const fr = firstEl.getBoundingClientRect();
        const lr = lastEl.getBoundingClientRect();
        const topSpace = fr.top - pr.top;
        const bottomSpace = pr.bottom - lr.bottom;
        const totalSpace = topSpace + bottomSpace;
        return { topSpace, bottomSpace, totalSpace, ratio: totalSpace > 0 ? topSpace / totalSpace : 0 };
      };
      const schedMetrics = ratioOf(
        document.getElementById("sched-list-host"),
        document.getElementById("sched-empty")
      );
      // 定时任务矮视口验证不裁切
      const schedHost = document.getElementById("sched-host");
      schedHost.style.height = "260px";
      const schedShort = {
        topClipped: document.getElementById("sched-empty").getBoundingClientRect().top
          < document.getElementById("sched-list-host").getBoundingClientRect().top,
      };
      schedHost.style.height = "900px";

      const fileMetrics = ratioOf(
        document.getElementById("file-content"),
        document.getElementById("file-icon"),
        document.getElementById("file-copy")
      );
      const readerMetrics = ratioOf(
        document.getElementById("reader-empty"),
        document.getElementById("reader-empty-text")
      );
      const initMetrics = ratioOf(
        document.getElementById("init-loading"),
        document.getElementById("init-status")
      );
      return { schedMetrics, schedShort, fileMetrics, readerMetrics, initMetrics };
    })()`);

      assertRatio46("定时任务空态", otherResults.schedMetrics);
      assert.equal(otherResults.schedShort.topClipped, false, "矮视口下定时任务空态不得被顶部裁切");
      assertRatio46("文件不可预览空态", otherResults.fileMetrics);
      assertRatio46("工作区阅读器空标签态", otherResults.readerMetrics);
      assertRatio46("启动加载页", otherResults.initMetrics);

      // 3. 手机端断点（390x844）验证 .welcome 不被 @media(max-width:760px) 的 16vh 覆盖
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      const mobileWelcome = await cdp.eval(`(() => {
      const convHost = document.getElementById("conv-host");
      convHost.style.height = "844px";
      const msgs = document.getElementById("messages");
      const welcome = document.createElement("div");
      welcome.className = "welcome";
      welcome.innerHTML = "<h1>继续本机的工作</h1><p>选择左侧会话，发送会话。</p>";
      msgs.replaceChildren(welcome);
      window.__syncMessagesEmptyState(msgs);
      const pr = msgs.getBoundingClientRect();
      const cr = welcome.getBoundingClientRect();
      const topSpace = cr.top - pr.top;
      const bottomSpace = pr.bottom - cr.bottom;
      return {
        marginTop: getComputedStyle(welcome).marginTop,
        topSpace, bottomSpace, totalSpace: topSpace + bottomSpace,
        ratio: (topSpace + bottomSpace) > 0 ? topSpace / (topSpace + bottomSpace) : 0,
      };
    })()`);
      assert.equal(mobileWelcome.marginTop, "0px", `手机端 .welcome 不应叠加 16vh 顶距，实际=${mobileWelcome.marginTop}`);
      assertRatio46("手机端会话欢迎页", mobileWelcome);

      // 4. 代理管理器整页初始态 .screen.ui-state-stage
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 1200,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.navigateAndWaitLoad(`${baseUrl}/manager.html`);
      assert.equal(
        await cdp.eval(`document.readyState === "complete" && Boolean(document.getElementById("manager-state"))`),
        true,
        `代理管理器缺省测试页应加载成功：${cdp.exceptions.join(" | ")}`,
      );
      const managerMetrics = await cdp.eval(`(() => {
      const screen = document.getElementById("manager-screen");
      const block = document.getElementById("manager-state");
      const pr = screen.getBoundingClientRect();
      const cr = block.getBoundingClientRect();
      const topSpace = cr.top - pr.top;
      const bottomSpace = pr.bottom - cr.bottom;
      return {
        display: getComputedStyle(screen).display,
        topSpace, bottomSpace, totalSpace: topSpace + bottomSpace,
        ratio: (topSpace + bottomSpace) > 0 ? topSpace / (topSpace + bottomSpace) : 0,
      };
    })()`);
      assert.equal(managerMetrics.display, "flex", "代理管理器 .screen.ui-state-stage 应由 @harness-shared-ui 切换为 flex");
      assertRatio46("代理管理器整页初始态", managerMetrics);

      assert.equal(cdp.exceptions.length, 0, `4:6 缺省定位验证不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
    } finally {
      await browser.close();
      await new Promise(resolve => server.close(resolve));
    }
  });

  test("真实浏览器验证（OPT-002）：全部菜单组件与日期时间浮层统一 120ms 关闭淡出、逻辑即时关闭、重开无残留且尊重减少动态", async t => {
    if (!sharedBrowser) {
      t.skip("本机未检测到 Chromium/Chrome/Edge，跳过菜单 120ms 淡出真实浏览器验证");
      return;
    }

    // ARCH-007：直接读取独立公共组件共享样式文件，不再从 style.css 做注释正则切片。
    const extractedSharedCss = await readFile(path.join(repoRoot, "assets/harness/styles/shared-ui.css"), "utf8");

    const html = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8">
  <title>OPT-002 Menu 120ms Fade-Out Test</title>
  <link rel="stylesheet" href="/style.css">
  <style>
    html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); }
    #host { padding: 32px; display: flex; gap: 16px; align-items: flex-start; }
  </style>
</head>
<body>
  <div id="host">
    <button id="popup-trigger" type="button" class="ui-button ui-button--secondary ui-button--md">打开菜单</button>
    <div id="dt-slot"></div>
    <div id="model-menu" class="composer-popover ui-menu model-settings" popover="manual" hidden style="left:40px;top:120px;bottom:auto;width:220px;height:120px">模型菜单</div>
    <div id="skill-menu" class="composer-popover ui-menu skill-menu" hidden style="left:280px;top:120px;bottom:auto;width:220px;height:120px">斜杠菜单</div>
    <div id="session-layer" class="session-related-menu-layer session-menu-pinned" popover="manual" hidden>
      <div id="session-card" class="session-related-menu" style="left:40px;top:260px;height:120px">会话菜单</div>
      <div id="session-context" class="ui-menu session-related-menu session-related-menu-context thread-row-popup" hidden style="left:360px;top:260px;height:80px">右键</div>
    </div>
    <div id="api-menu" class="instance-api-model-menu" hidden style="left:520px;top:120px;width:200px;height:100px">API 模型</div>
  </div>
  <script type="module">
    import { openPopup, closePopup, activePopup } from "/ui/popup.js";
    import { createDateTimePicker, openDateTimePicker, closeDateTimePicker } from "/ui/datetime.js";
    import { dismissMenuNode, flushClosingMenus } from "/ui/menu-parts.js";

    const popupTrigger = document.getElementById("popup-trigger");
    popupTrigger.menuOptions = [
      { value: "one", label: "选项一", action: () => {} },
      { value: "more", label: "子菜单", submenu: [{ value: "sub1", label: "子项一", action: () => {} }] },
    ];
    const dtTrigger = createDateTimePicker({ mode: "datetime", triggerMode: "icon" });
    document.getElementById("dt-slot").append(dtTrigger);

    window.__opt002 = {
      openPopup: () => openPopup(popupTrigger),
      openPreloadPopup: () => {
        let loads = 0;
        let resolveLoaded = null;
        const loaded = new Promise(resolve => { resolveLoaded = resolve; });
        const asyncTrigger = document.getElementById("popup-trigger");
        const prev = asyncTrigger.menuOptions;
        asyncTrigger.menuOptions = [
          { value: "rename", label: "重命名", action: () => {} },
          {
            value: "openIn",
            label: "打开方式",
            submenuKey: "preload-demo",
            submenu: async () => {
              loads += 1;
              await new Promise(r => setTimeout(r, 15));
              queueMicrotask(() => resolveLoaded?.());
              return [
                { value: "vscode", label: "VS Code", action: () => {} },
                { value: "powershell", label: "PowerShell", action: () => {} },
              ];
            }
          }
        ];
        openPopup(asyncTrigger);
        return { getLoads: () => loads, loaded, restore: () => { asyncTrigger.menuOptions = prev; } };
      },
      closePopup: (immediate = false) => closePopup(true, { immediate }),
      flushClosing: () => flushClosingMenus(),
      hasActivePopup: () => Boolean(activePopup),
      openDateTime: () => openDateTimePicker(dtTrigger),
      closeDateTime: () => closeDateTimePicker({ restoreFocus: true }),
      openApprovalSplit: () => {
        const node = document.createElement("div");
        node.className = "approval-split-menu";
        node.textContent = "始终允许";
        node.style.left = "40px";
        node.style.top = "420px";
        document.body.append(node);
        return node;
      },
      closeApprovalSplit: (node) => dismissMenuNode(node),
    };
    window.__opt002Ready = true;
  </script>
</body>
</html>`;

    const managerHtml = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8">
  <title>OPT-002 Manager Shared Fade-Out Test</title>
  <link rel="stylesheet" href="/manager-shared.css">
</head>
<body>
  <button id="mgr-trigger" type="button">触发</button>
  <script type="module">
    import { openPopup, closePopup } from "/ui/popup.js";
    const t = document.getElementById("mgr-trigger");
    t.menuOptions = [{ value: "a", label: "渠道 A", action: () => {} }];
    window.__mgr = { open: () => openPopup(t), close: () => closePopup(false) };
    window.__mgrReady = true;
  </script>
</body>
</html>`;

    const server = http.createServer(async (req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath === "/" || urlPath === "/opt002.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      if (urlPath === "/manager.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(managerHtml);
        return;
      }
      if (urlPath === "/manager-shared.css") {
        res.writeHead(200, { "content-type": "text/css; charset=utf-8" });
        res.end(extractedSharedCss);
        return;
      }
      await serveHarnessStaticAsset(res, urlPath, { assetRoot });
    });

    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const browser = await openIsolatedBrowserPage();
    const { cdp } = browser;

    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 1200,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.navigateAndWaitLoad(`${baseUrl}/opt002.html`);
      assert.equal(await cdp.eval(`window.__opt002Ready === true`), true, `OPT-002 测试页应加载成功：${cdp.exceptions.join(" | ")}`);

      // 1. 通用弹层 .ui-popup：打开瞬间必须立即以 opacity=1 显示（无入场动画）；关闭瞬间 #active-popup 归零且 pointer-events:none，中段 0<opacity<1 且时长 0.12s，180ms 后彻底移除
      const popupCheck = await cdp.eval(`(async () => {
      window.__opt002.openPopup();
      const openNode = document.getElementById("active-popup");
      const openImmediate = {
        exists: Boolean(openNode),
        opacity: openNode ? Number(getComputedStyle(openNode).opacity) : -1,
        animName: openNode ? getComputedStyle(openNode).animationName : "",
        animCount: openNode ? openNode.getAnimations().length : -1,
      };
      const beforeId = Boolean(document.getElementById("active-popup"));
      window.__opt002.closePopup();
      const immediate = {
        activePopup: window.__opt002.hasActivePopup(),
        byId: Boolean(document.getElementById("active-popup")),
        closingNodes: document.querySelectorAll(".ui-popup.ui-menu-closing").length,
        animName: getComputedStyle(document.querySelector(".ui-popup.ui-menu-closing")).animationName,
        animDur: getComputedStyle(document.querySelector(".ui-popup.ui-menu-closing")).animationDuration,
        animEase: getComputedStyle(document.querySelector(".ui-popup.ui-menu-closing")).animationTimingFunction,
        pe: getComputedStyle(document.querySelector(".ui-popup.ui-menu-closing")).pointerEvents,
        ariaHidden: document.querySelector(".ui-popup.ui-menu-closing").getAttribute("aria-hidden"),
      };
      const midEl = document.querySelector(".ui-popup.ui-menu-closing");
      // 使用 Web Animations API 精确定位到 50ms 中段采样，避免高并发负载下 setTimeout 与首帧合成竞态导致误判
      const midAnims = midEl ? midEl.getAnimations() : [];
      for (const anim of midAnims) {
        anim.pause();
        anim.currentTime = 50;
      }
      const midOpacity = midEl ? Number(getComputedStyle(midEl).opacity) : -1;
      const midScale = midEl ? parseFloat(getComputedStyle(midEl).scale) : -1;
      for (const anim of midAnims) anim.play();
      return { openImmediate, beforeId, immediate, midOpacity, midScale };
    })()`);
      await waitForCondition(cdp, `document.querySelectorAll(".ui-popup").length === 0`, { timeoutMs: 600 });
      const popupAfterNodes = await cdp.eval(`document.querySelectorAll(".ui-popup").length`);
      assert.equal(popupCheck.openImmediate.exists, true);
      assert.equal(popupCheck.openImmediate.opacity, 1, ".ui-popup 打开瞬间必须立即 opacity=1，不得渐显");
      assert.equal(popupCheck.openImmediate.animName, "none", ".ui-popup 打开时不得附带入场动画");
      assert.equal(popupCheck.openImmediate.animCount, 0, ".ui-popup 打开瞬间不得有运行中的动画");
      assert.equal(popupCheck.beforeId, true);
      assert.equal(popupCheck.immediate.activePopup, false, "关闭瞬间逻辑态 activePopup 应立即清空");
      assert.equal(popupCheck.immediate.byId, false, "关闭瞬间 #active-popup id 应立即剥离");
      assert.equal(popupCheck.immediate.closingNodes, 1);
      assert.equal(popupCheck.immediate.animName, "menu-fade-out");
      assert.equal(popupCheck.immediate.animDur, "0.12s");
      assert.equal(popupCheck.immediate.animEase, "cubic-bezier(0.4, 0, 1, 1)", "菜单关闭必须采用 Ease-In 曲线");
      assert.equal(popupCheck.immediate.pe, "none");
      assert.equal(popupCheck.immediate.ariaHidden, "true");
      assert.ok(popupCheck.midOpacity > 0 && popupCheck.midOpacity < 1, `.ui-popup 淡出中段应处于半透明状态，实际 opacity=${popupCheck.midOpacity}`);
      assert.ok(popupCheck.midScale > 0.95 && popupCheck.midScale < 1, `.ui-popup 退场中段应同步微缩放（1→0.96），实际 scale=${popupCheck.midScale}`);
      assert.equal(popupAfterNodes, 0, "120ms 淡出结束后 .ui-popup 必须彻底卸载");

      // 2. 淡出中途快速重开同一触发器：旧节点立即清理，仅存在 1 个可用新弹窗
      const rapidReopen = await cdp.eval(`(async () => {
      window.__opt002.openPopup();
      await new Promise(r => requestAnimationFrame(r));
      window.__opt002.closePopup();
      const closingPopup = document.querySelector(".ui-popup.ui-menu-closing");
      if (closingPopup) {
        void getComputedStyle(closingPopup).opacity;
        for (const anim of closingPopup.getAnimations()) anim.currentTime = 30;
      }
      window.__opt002.openPopup();
      const count = document.querySelectorAll(".ui-popup").length;
      const hasActive = Boolean(document.getElementById("active-popup"));
      window.__opt002.closePopup();
      return { count, hasActive };
    })()`);
      await waitForCondition(cdp, `document.querySelectorAll(".ui-popup").length === 0`, { timeoutMs: 600 });
      const rapidFinalCount = await cdp.eval(`document.querySelectorAll(".ui-popup").length`);
      assert.equal(rapidReopen.count, 1, "淡出中途重开同触发器不得残留双层菜单");
      assert.equal(rapidReopen.hasActive, true);
      assert.equal(rapidFinalCount, 0);

      // 2b. 二级子菜单 .popup-submenu 独立关闭与随父关闭均具备 0.12s 淡出，且模态弹窗打开前的 flushClosing 立即清屏
      const submenuPhase1 = await cdp.eval(`(async () => {
      window.__opt002.openPopup();
      const moreBtn = [...document.querySelectorAll("#active-popup button")].find(b => b.textContent.includes("子菜单"));
      moreBtn.click();
      const subBefore = Boolean(document.querySelector(".popup-submenu"));
      // 独立关闭子菜单（Esc）
      const subNode = document.querySelector(".popup-submenu");
      subNode.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      const subClosing = document.querySelector(".popup-submenu.ui-menu-closing");
      const subDur = subClosing ? getComputedStyle(subClosing).animationDuration : "";
      const subAnims = subClosing ? subClosing.getAnimations() : [];
      for (const anim of subAnims) {
        anim.pause();
        anim.currentTime = 45;
      }
      const subMid = subClosing ? Number(getComputedStyle(subClosing).opacity) : -1;
      for (const anim of subAnims) anim.play();
      return { subBefore, subDur, subMid };
    })()`);
      await waitForCondition(cdp, `document.querySelectorAll(".popup-submenu").length === 0`, { timeoutMs: 600 });
      const submenuPhase2 = await cdp.eval(`(() => {
      const subAfter = document.querySelectorAll(".popup-submenu").length;
      const parentStillOpen = Boolean(document.getElementById("active-popup"));
      // 再次打开子菜单后，关闭父菜单并在淡出途中模拟模态窗打开 flushClosing
      const moreBtn = [...document.querySelectorAll("#active-popup button")].find(b => b.textContent.includes("子菜单"));
      moreBtn.click();
      window.__opt002.closePopup(false);
      const closingBoth = document.querySelectorAll(".ui-popup.ui-menu-closing").length;
      window.__opt002.flushClosing();
      const afterFlush = document.querySelectorAll(".ui-popup").length;
      return { subAfter, parentStillOpen, closingBoth, afterFlush };
    })()`);
      assert.equal(submenuPhase1.subBefore, true);
      assert.equal(submenuPhase1.subDur, "0.12s", "二级子菜单关闭淡出时长应为 0.12s");
      assert.ok(submenuPhase1.subMid > 0 && submenuPhase1.subMid < 1, `二级子菜单淡出中段应半透明，实际=${submenuPhase1.subMid}`);
      assert.equal(submenuPhase2.subAfter, 0);
      assert.equal(submenuPhase2.parentStillOpen, true);
      assert.equal(submenuPhase2.closingBoth, 2, "关闭父菜单时父子菜单应同步进入淡出态");
      assert.equal(submenuPhase2.afterFlush, 0, "模态弹窗打开前 flushClosingMenus 必须立刻清理所有淡出中的 top-layer 浮层");

      // 2c. 异步“打开方式”子菜单：父菜单打开时即提前预加载，点击“打开方式”同帧直接显示真实应用列表而非“正在加载打开方式…”
      const preloadSubmenu = await cdp.eval(`(async () => {
      const handle = window.__opt002.openPreloadPopup();
      const loadsRightAfterParentOpen = handle.getLoads();
      await handle.loaded;
      await new Promise(r => requestAnimationFrame(r));
      const openInBtn = [...document.querySelectorAll("#active-popup button")].find(b => b.dataset.value === "openIn");
      openInBtn.click();
      const subNode = document.querySelector(".popup-submenu");
      const immediate = {
        loadsAfterClick: handle.getLoads(),
        ariaBusy: subNode ? subNode.getAttribute("aria-busy") : "missing",
        opacity: subNode ? Number(getComputedStyle(subNode).opacity) : -1,
        values: subNode ? [...subNode.querySelectorAll(".popup-list button")].map(b => b.dataset.value) : [],
        labels: subNode ? [...subNode.querySelectorAll(".popup-list button")].map(b => b.textContent.trim()) : [],
      };
      window.__opt002.closePopup(true);
      handle.restore();
      return { loadsRightAfterParentOpen, immediate };
    })()`);
      assert.equal(preloadSubmenu.loadsRightAfterParentOpen, 1, "父菜单展开时必须已触发打开方式预加载");
      assert.equal(preloadSubmenu.immediate.loadsAfterClick, 1, "点击已预加载的打开方式不得重复请求");
      assert.equal(preloadSubmenu.immediate.ariaBusy, null, "点击预加载就绪的打开方式不得出现 aria-busy 加载态");
      assert.equal(preloadSubmenu.immediate.opacity, 1, "打开方式子菜单展开瞬间必须立即以 opacity=1 显示");
      assert.deepEqual(preloadSubmenu.immediate.values, ["vscode", "powershell"]);
      assert.deepEqual(preloadSubmenu.immediate.labels, ["VS Code", "PowerShell"]);

      // 3. 日期时间浮层 .ui-datetime-popover 与审批拆分菜单 .approval-split-menu：打开瞬间直接显示，关闭 0.12s 淡出并干净移除
      const dtPhase = await cdp.eval(`(async () => {
      window.__opt002.openDateTime();
      const dtOpenNode = document.querySelector(".ui-datetime-popover");
      const dtOpen = {
        opacity: dtOpenNode ? Number(getComputedStyle(dtOpenNode).opacity) : -1,
        animName: dtOpenNode ? getComputedStyle(dtOpenNode).animationName : "",
        animCount: dtOpenNode ? dtOpenNode.getAnimations().length : -1,
      };
      window.__opt002.closeDateTime();
      const dtClosing = document.querySelector(".ui-datetime-popover.ui-menu-closing");
      const dtDur = dtClosing ? getComputedStyle(dtClosing).animationDuration : "";
      const dtPe = dtClosing ? getComputedStyle(dtClosing).pointerEvents : "";
      const dtAnims = dtClosing ? dtClosing.getAnimations() : [];
      for (const anim of dtAnims) {
        anim.pause();
        anim.currentTime = 45;
      }
      const dtMid = dtClosing ? Number(getComputedStyle(dtClosing).opacity) : -1;
      for (const anim of dtAnims) anim.play();
      return { dtOpen, dtDur, dtPe, dtMid };
    })()`);
      await waitForCondition(cdp, `document.querySelectorAll(".ui-datetime-popover").length === 0`, { timeoutMs: 600 });
      const dtAfter = await cdp.eval(`document.querySelectorAll(".ui-datetime-popover").length`);

      const splitPhase = await cdp.eval(`(async () => {
      const splitNode = window.__opt002.openApprovalSplit();
      const splitOpen = {
        opacity: Number(getComputedStyle(splitNode).opacity),
        animName: getComputedStyle(splitNode).animationName,
        animCount: splitNode.getAnimations().length,
      };
      window.__opt002.closeApprovalSplit(splitNode);
      const splitDur = getComputedStyle(splitNode).animationDuration;
      const splitAnims = splitNode.getAnimations();
      for (const anim of splitAnims) {
        anim.pause();
        anim.currentTime = 45;
      }
      const splitMid = Number(getComputedStyle(splitNode).opacity);
      for (const anim of splitAnims) anim.play();
      return { splitOpen, splitDur, splitMid };
    })()`);
      await waitForCondition(cdp, `document.querySelectorAll(".approval-split-menu").length === 0`, { timeoutMs: 600 });
      const splitAfter = await cdp.eval(`document.querySelectorAll(".approval-split-menu").length`);

      const dtAndSplit = { ...dtPhase, dtAfter, ...splitPhase, splitAfter };
      assert.equal(dtAndSplit.dtOpen.opacity, 1, ".ui-datetime-popover 打开瞬间必须立即 opacity=1");
      assert.equal(dtAndSplit.dtOpen.animName, "none", ".ui-datetime-popover 打开时不得附带入场动画");
      assert.equal(dtAndSplit.dtOpen.animCount, 0);
      assert.equal(dtAndSplit.splitOpen.opacity, 1, ".approval-split-menu 打开瞬间必须立即 opacity=1");
      assert.equal(dtAndSplit.splitOpen.animName, "none");
      assert.equal(dtAndSplit.splitOpen.animCount, 0);
      assert.equal(dtAndSplit.dtDur, "0.12s");
      assert.equal(dtAndSplit.dtPe, "none");
      assert.ok(dtAndSplit.dtMid > 0 && dtAndSplit.dtMid < 1, `日期浮层淡出中段应半透明，实际=${dtAndSplit.dtMid}`);
      assert.equal(dtAndSplit.dtAfter, 0);
      assert.equal(dtAndSplit.splitDur, "0.12s");
      assert.ok(dtAndSplit.splitMid > 0 && dtAndSplit.splitMid < 1, `审批拆分菜单淡出中段应半透明，实际=${dtAndSplit.splitMid}`);
      assert.equal(dtAndSplit.splitAfter, 0);

      // 4. 常驻 [hidden] 菜单（model-settings、skill-menu、session-related-menu-layer、session-related-menu-context、instance-api-model-menu）：
      // 首次打开与关闭中途快速重开都必须立即 opacity=1 且无入场/反向过渡，关闭仍保留 120ms 淡出
      const hiddenMenus = await cdp.eval(`(async () => {
      const m = document.getElementById("model-menu");
      const s = document.getElementById("skill-menu");
      const l = document.getElementById("session-layer");
      const card = document.getElementById("session-card");
      const c = document.getElementById("session-context");
      const a = document.getElementById("api-menu");
      const readOpenState = (el) => ({
        op: Number(getComputedStyle(el).opacity),
        animName: getComputedStyle(el).animationName,
        animCount: el.getAnimations().length,
      });
      m.hidden = false; m.showPopover();
      s.hidden = false;
      l.hidden = false; l.showPopover();
      c.hidden = false;
      a.hidden = false;
      const coldOpen = {
        m: readOpenState(m),
        s: readOpenState(s),
        l: readOpenState(l),
        c: readOpenState(c),
        a: readOpenState(a),
      };
      // 先触发一次关闭，在淡出 30ms 中途立即重开，验证不会反向淡入
      m.hidePopover(); m.hidden = true;
      s.hidden = true;
      l.hidePopover(); l.hidden = true;
      c.hidden = true;
      a.hidden = true;
      for (const el of [m, s, l, card, c, a]) {
        void getComputedStyle(el).opacity;
        for (const anim of el.getAnimations()) anim.currentTime = 30;
      }
      m.hidden = false; m.showPopover();
      s.hidden = false;
      l.hidden = false; l.showPopover();
      c.hidden = false;
      a.hidden = false;
      const rapidOpen = {
        m: readOpenState(m),
        s: readOpenState(s),
        l: readOpenState(l),
        c: readOpenState(c),
        a: readOpenState(a),
      };
      const openPe = { cardPe: getComputedStyle(card).pointerEvents, ctxPe: getComputedStyle(c).pointerEvents };
      // 先单独隐藏右键子菜单 c，确认在 pinned 展开态下 c 立即变为 pointer-events:none 而主卡片仍可点击
      c.hidden = true;
      const ctxOnlyHiddenPe = { cardPe: getComputedStyle(card).pointerEvents, ctxPe: getComputedStyle(c).pointerEvents };
      // 再关闭主会话菜单及其他常驻菜单
      m.hidePopover(); m.hidden = true;
      s.hidden = true;
      l.hidePopover(); l.hidden = true;
      a.hidden = true;
      const hiddenAnims = [];
      for (const el of [m, s, l, card, c, a]) {
        void getComputedStyle(el).opacity;
        for (const anim of el.getAnimations()) {
          anim.pause();
          anim.currentTime = 45;
          hiddenAnims.push(anim);
        }
      }
      const mid = {
        mHidden: m.hidden, mOp: Number(getComputedStyle(m).opacity), mPe: getComputedStyle(m).pointerEvents,
        sHidden: s.hidden, sOp: Number(getComputedStyle(s).opacity), sPe: getComputedStyle(s).pointerEvents,
        lHidden: l.hidden, lOp: Number(getComputedStyle(l).opacity), lPe: getComputedStyle(l).pointerEvents, lScale: getComputedStyle(l).scale,
        cardPe: getComputedStyle(card).pointerEvents, cardScale: parseFloat(getComputedStyle(card).scale),
        cHidden: c.hidden, cOp: Number(getComputedStyle(c).opacity), cPe: getComputedStyle(c).pointerEvents,
        aHidden: a.hidden, aOp: Number(getComputedStyle(a).opacity), aPe: getComputedStyle(a).pointerEvents,
      };
      for (const anim of hiddenAnims) anim.play();
      return { coldOpen, rapidOpen, openPe, ctxOnlyHiddenPe, mid };
    })()`);
      const hiddenMenusEnd = await waitForCondition(
        cdp,
        `(() => {
        const end = {
          mDisp: getComputedStyle(document.getElementById("model-menu")).display,
          sDisp: getComputedStyle(document.getElementById("skill-menu")).display,
          lDisp: getComputedStyle(document.getElementById("session-layer")).display,
          cDisp: getComputedStyle(document.getElementById("session-context")).display,
          aDisp: getComputedStyle(document.getElementById("api-menu")).display,
        };
        return Object.values(end).every(v => v === "none") ? end : null;
      })()`,
        { timeoutMs: 600 },
      );
      hiddenMenus.end = hiddenMenusEnd;
      for (const [key, label] of [
        ["m", "模型菜单"],
        ["s", "斜杠菜单"],
        ["l", "会话菜单"],
        ["c", "会话右键菜单"],
        ["a", "实例 API 模型下拉"],
      ]) {
        assert.equal(hiddenMenus.coldOpen[key].op, 1, `${label} 首次打开瞬间必须立即 opacity=1`);
        assert.equal(hiddenMenus.coldOpen[key].animName, "none", `${label} 首次打开不得附带入场动画`);
        assert.equal(hiddenMenus.coldOpen[key].animCount, 0, `${label} 首次打开不得触发运行中的动画或过渡`);
        assert.equal(hiddenMenus.rapidOpen[key].op, 1, `${label} 淡出中途快速重开必须立即 opacity=1，不得反向淡入`);
        assert.equal(hiddenMenus.rapidOpen[key].animCount, 0, `${label} 淡出中途快速重开不得存在反向过渡`);
      }
      assert.equal(hiddenMenus.openPe.cardPe, "auto");
      assert.equal(hiddenMenus.openPe.ctxPe, "auto");
      assert.equal(hiddenMenus.ctxOnlyHiddenPe.cardPe, "auto");
      assert.equal(hiddenMenus.ctxOnlyHiddenPe.ctxPe, "none", "pinned 状态下单独关闭内部右键菜单时，淡出期其 pointer-events 必须立即为 none");
      assert.equal(hiddenMenus.mid.cardPe, "none", "pinned 会话菜单关闭淡出期间，内部 .session-related-menu 卡片的 pointer-events 必须立即为 none");
      assert.equal(hiddenMenus.mid.lScale, "none", "全屏承接层 .session-related-menu-layer 禁止叠加缩放");
      assert.ok(
        hiddenMenus.mid.cardScale > 0.95 && hiddenMenus.mid.cardScale < 1,
        `会话菜单关闭中段微缩放应落在内部卡片 .session-related-menu 上，实际 scale=${hiddenMenus.mid.cardScale}`,
      );
      for (const [key, label] of [
        ["m", "模型菜单"],
        ["s", "斜杠菜单"],
        ["l", "会话菜单"],
        ["c", "会话右键菜单"],
        ["a", "实例 API 模型下拉"],
      ]) {
        assert.equal(hiddenMenus.mid[`${key}Hidden`], true, `${label} 关闭瞬间 hidden 必须立即为 true`);
        assert.equal(hiddenMenus.mid[`${key}Pe`], "none", `${label} 淡出期间 pointer-events 必须为 none`);
        assert.ok(
          hiddenMenus.mid[`${key}Op`] > 0 && hiddenMenus.mid[`${key}Op`] < 1,
          `${label} 45ms 中段应处于淡出态，实际 opacity=${hiddenMenus.mid[`${key}Op`]}`,
        );
        assert.equal(hiddenMenus.end[`${key}Disp`], "none", `${label} 120ms 淡出后必须回到 display:none`);
      }

      // 5. prefers-reduced-motion: reduce 下动态与常驻菜单均立即关闭不等待 120ms
      await cdp.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      });
      const reducedCheck = await cdp.eval(`(() => {
      window.__opt002.openPopup();
      window.__opt002.closePopup();
      const s = document.getElementById("skill-menu");
      s.hidden = false;
      s.hidden = true;
      const l = document.getElementById("session-layer");
      l.hidden = false; l.showPopover();
      l.hidePopover(); l.hidden = true;
      return {
        popupCount: document.querySelectorAll(".ui-popup").length,
        skillDisp: getComputedStyle(s).display,
        sessionDisp: getComputedStyle(l).display,
      };
    })()`);
      assert.equal(reducedCheck.popupCount, 0, "prefers-reduced-motion:reduce 下关闭动态菜单必须立即卸载");
      assert.equal(reducedCheck.skillDisp, "none", "prefers-reduced-motion:reduce 下关闭斜杠菜单必须立即 display:none");
      assert.equal(reducedCheck.sessionDisp, "none", "prefers-reduced-motion:reduce 下关闭会话菜单必须立即 display:none");

      // 6. 独立代理管理器共享样式区块（@harness-shared-ui）同样打开立即显示且关闭具备 0.12s 淡出
      await cdp.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
      });
      await cdp.navigateAndWaitLoad(`${baseUrl}/manager.html`);
      assert.equal(await cdp.eval(`window.__mgrReady === true`), true);
      const mgrCheck = await cdp.eval(`(async () => {
      window.__mgr.open();
      const openEl = document.querySelector(".ui-popup");
      const openState = {
        op: openEl ? Number(getComputedStyle(openEl).opacity) : -1,
        animName: openEl ? getComputedStyle(openEl).animationName : "",
        animCount: openEl ? openEl.getAnimations().length : -1,
      };
      window.__mgr.close();
      const closing = document.querySelector(".ui-popup.ui-menu-closing");
      const dur = closing ? getComputedStyle(closing).animationDuration : "";
      const mgrAnims = closing ? closing.getAnimations() : [];
      for (const anim of mgrAnims) {
        anim.pause();
        anim.currentTime = 45;
      }
      const midOp = closing ? Number(getComputedStyle(closing).opacity) : -1;
      for (const anim of mgrAnims) anim.play();
      return { openState, dur, midOp };
    })()`);
      await waitForCondition(cdp, `document.querySelectorAll(".ui-popup").length === 0`, { timeoutMs: 600 });
      mgrCheck.after = await cdp.eval(`document.querySelectorAll(".ui-popup").length`);
      assert.equal(mgrCheck.openState.op, 1, "代理管理器菜单打开瞬间必须立即 opacity=1");
      assert.equal(mgrCheck.openState.animName, "none", "代理管理器菜单打开不得附带入场动画");
      assert.equal(mgrCheck.openState.animCount, 0);
      assert.equal(mgrCheck.dur, "0.12s", "代理管理器共享样式区块中的菜单淡出时长应为 0.12s");
      assert.ok(mgrCheck.midOp > 0 && mgrCheck.midOp < 1, `代理管理器菜单淡出中段应半透明，实际=${mgrCheck.midOp}`);
      assert.equal(mgrCheck.after, 0);

      assert.equal(cdp.exceptions.length, 0, `OPT-002 真实浏览器验证不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
    } finally {
      await browser.close();
      await new Promise(resolve => server.close(resolve));
    }
  });

  test("真实浏览器验证：隐式文件路径定态保持原长 inline 折行不坍缩，且 .messages 收缩缓冲吸收 2 行→1 行防整页跳动", async t => {
    if (!sharedBrowser) {
      t.skip("本机未检测到 Chromium/Chrome/Edge，跳过会话布局防跳动真实浏览器验证");
      return;
    }
    const fixtureHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <link rel="stylesheet" href="/style.css">
  <style>
    :root { --code-font-family: "Cascadia Code", Consolas, monospace; --code-font-weight: 500; }
    body { margin: 0; height: 100vh; display: flex; flex-direction: column; }
    #messages { width: 420px; height: 320px; flex: none; margin: 0 auto; border: 1px solid #ccc; }
  </style>
</head>
<body>
  <div id="messages" class="messages"></div>
  <script type="module">
    import {
      clearScrollShrinkBuffer, createWidthScrollAnchor, decayScrollShrinkBufferOnUserScroll,
      getScrollShrinkBufferPx, noteScrollShrinkBaseline, settlePendingFileReference,
      settleScrollAfterContentChange, withStableMessageLayout
    } from "/markdown.js";
    window.__stab = {
      clearScrollShrinkBuffer, createWidthScrollAnchor, decayScrollShrinkBufferOnUserScroll,
      getScrollShrinkBufferPx, noteScrollShrinkBaseline, settlePendingFileReference,
      settleScrollAfterContentChange, withStableMessageLayout
    };
    window.__stabReady = true;
  </script>
</body>
</html>`;
    const server = http.createServer(async (req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath === "/" || urlPath === "/stability-fixture.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(fixtureHtml);
        return;
      }
      await serveHarnessStaticAsset(res, urlPath, { assetRoot });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const browser = await openIsolatedBrowserPage();
    const { cdp } = browser;
    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 1200,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.navigateAndWaitLoad(`${baseUrl}/stability-fixture.html`);
      assert.equal(await cdp.eval("window.__stabReady === true"), true);

      const res = await cdp.eval(`(async () => {
      const root = document.getElementById("messages");
      const anchor = window.__stab.createWidthScrollAnchor({ getRoot: () => root, isFollowing: () => true });
      let unsuppressedScrolls = 0;
      let lastTop = 0;
      root.onscroll = () => {
        if (anchor.consumeProgrammaticScroll(root)) { lastTop = root.scrollTop; return; }
        unsuppressedScrolls++;
        if (root.scrollTop < lastTop) window.__stab.decayScrollShrinkBufferOnUserScroll(root);
        lastTop = root.scrollTop;
      };
      const frag = document.createDocumentFragment();
      for (let i = 0; i < 10; i++) {
        const turn = document.createElement("section");
        turn.className = "turn";
        const msg = document.createElement("article");
        msg.className = "message agent-message";
        msg.dataset.idx = String(i);
        msg.innerHTML = '<div class="markdown"><p>第 ' + i + ' 条消息用于填充足够的滚动高度以测试贴底跟随与局部高度变化。</p></div>';
        turn.append(msg);
        frag.append(turn);
      }
      const lastTurn = document.createElement("section");
      lastTurn.className = "turn";
      lastTurn.innerHTML = '<article class="message agent-message" id="target-msg"><div class="markdown">'
        + '<p id="path-para">查看 <code id="pending-code" class="pending-file-reference" data-pending-file-path="crates/elves-harness/src/remote_access/history_projection.rs" data-pending-file-line="128">crates/elves-harness/src/remote_access/history_projection.rs:128</code> 的实现。</p>'
        + '<p id="shrink-para">这一段初始有两行文字内容用于模拟流式渲染时临时占了两行高度然后变回一行的场景测试文本。</p>'
        + '</div></article>';
      frag.append(lastTurn);
      root.append(frag);
      root.scrollTop = root.scrollHeight;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      unsuppressedScrolls = 0;
      lastTop = root.scrollTop;

      const upperMsg = root.querySelector('[data-idx="8"]');
      const pathPara = document.getElementById("path-para");
      const pendingEl = document.getElementById("pending-code");
      const pendingStyle = getComputedStyle(pendingEl);
      const beforeCodeFont = pendingStyle.fontFamily;
      const beforeCodeWeight = pendingStyle.fontWeight;
      const beforePathHeight = Math.round(pathPara.getBoundingClientRect().height);
      const beforeUpperTop = Math.round(upperMsg.getBoundingClientRect().top);

      // 1) 定态长隐式文件路径：保留完整路径文字、inline 排版与自定义代码字体/字重
      window.__stab.withStableMessageLayout(root, () => {
        window.__stab.settlePendingFileReference(pendingEl, true, { openFile() {} });
      }, { follow: true, onScrollChange: (node, beforeTop, meta) => anchor.noteProgrammaticScroll(node, beforeTop, meta) });
      const upgraded = pathPara.querySelector("a.message-file-reference");
      const afterPathHeight = Math.round(pathPara.getBoundingClientRect().height);
      const upgradedStyle = upgraded ? getComputedStyle(upgraded) : null;
      const upgradedDisplay = upgradedStyle ? upgradedStyle.display : "";
      const upgradedCodeFont = upgradedStyle ? upgradedStyle.fontFamily : "";
      const upgradedCodeWeight = upgradedStyle ? upgradedStyle.fontWeight : "";
      const upgradedLabel = upgraded?.querySelector(".message-file-label")?.textContent || "";

      // 2) 模拟尾部 2 行内容收缩为 1 行：收缩缓冲吸收高度差，上方消息零跳动，且中间 clamp 排队的异步 scroll 被抑制
      const shrinkPara = document.getElementById("shrink-para");
      const beforeShrinkTop = Math.round(upperMsg.getBoundingClientRect().top);
      const beforeShrinkScrollTop = Math.round(root.scrollTop);
      const beforeShrinkParaH = Math.round(shrinkPara.getBoundingClientRect().height);
      const baseline = window.__stab.noteScrollShrinkBaseline(root);
      shrinkPara.textContent = "变成一行。";
      const shrinkMutated = window.__stab.settleScrollAfterContentChange(root, baseline, { follow: true, allowAbsorb: true });
      anchor.noteProgrammaticScroll(root, beforeShrinkScrollTop, { force: shrinkMutated });
      const afterShrinkParaH = Math.round(shrinkPara.getBoundingClientRect().height);
      const afterShrinkTop = Math.round(upperMsg.getBoundingClientRect().top);
      const afterShrinkScrollTop = Math.round(root.scrollTop);
      const absorbedBuffer = window.__stab.getScrollShrinkBufferPx(root);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const leakedScrollsAfterShrink = unsuppressedScrolls;

      // 3) 后续内容再增长回两行：优先消费缓冲，上方消息依然纹丝不动
      const growBase = window.__stab.noteScrollShrinkBaseline(root);
      shrinkPara.textContent = "这一段初始有两行文字内容用于模拟流式渲染时临时占了两行高度然后变回一行的场景测试文本。";
      const growMutated = window.__stab.settleScrollAfterContentChange(root, growBase, { follow: true, allowAbsorb: true });
      anchor.noteProgrammaticScroll(root, afterShrinkScrollTop, { force: growMutated });
      const afterRegrowBuffer = window.__stab.getScrollShrinkBufferPx(root);
      const afterRegrowTop = Math.round(upperMsg.getBoundingClientRect().top);

      // 4) 再次收缩后验证 allowShrinkAbsorb: false 立即清零既有缓冲
      const shrinkBase2 = window.__stab.noteScrollShrinkBaseline(root);
      shrinkPara.textContent = "变成一行。";
      const shrinkMutated2 = window.__stab.settleScrollAfterContentChange(root, shrinkBase2, { follow: true, allowAbsorb: true });
      anchor.noteProgrammaticScroll(root, root.scrollTop, { force: shrinkMutated2 });
      const bufBeforeManualClear = window.__stab.getScrollShrinkBufferPx(root);
      const manualBase = window.__stab.noteScrollShrinkBaseline(root);
      const manualMutated = window.__stab.settleScrollAfterContentChange(root, manualBase, { follow: true, allowAbsorb: false });
      anchor.noteProgrammaticScroll(root, root.scrollTop, { force: manualMutated });
      const bufAfterManualClear = window.__stab.getScrollShrinkBufferPx(root);

      // 5) 再次长回两行再收缩后通过真实 onscroll 向上滚动，验证移出视口的缓冲自动无感裁减且不推动当前可视正文
      shrinkPara.textContent = "这一段初始有两行文字内容用于模拟流式渲染时临时占了两行高度然后变回一行的场景测试文本。";
      root.scrollTop = root.scrollHeight;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const shrinkBase3 = window.__stab.noteScrollShrinkBaseline(root);
      shrinkPara.textContent = "变成一行。";
      const shrinkMutated3 = window.__stab.settleScrollAfterContentChange(root, shrinkBase3, { follow: true, allowAbsorb: true });
      anchor.noteProgrammaticScroll(root, root.scrollTop, { force: shrinkMutated3 });
      // 等待 markdown.js::noteProgrammaticScroll 的 80ms 程序化滚动抑制窗口自然过期，确保后续上滚按真实用户 onscroll 处理
      await new Promise(r => setTimeout(r, 100));
      const bufBeforeUp = window.__stab.getScrollShrinkBufferPx(root);
      const topBeforeDecay = Math.round(upperMsg.getBoundingClientRect().top);
      root.scrollTop = Math.max(0, root.scrollTop - 80);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const bufAfterUp = window.__stab.getScrollShrinkBufferPx(root);
      const topAfterDecay = Math.round(upperMsg.getBoundingClientRect().top);
      anchor.dispose();

      return {
        beforePathHeight, afterPathHeight, upgradedDisplay, upgradedLabel,
        beforeCodeFont, beforeCodeWeight, upgradedCodeFont, upgradedCodeWeight,
        beforeUpperTop, beforeShrinkParaH, afterShrinkParaH,
        beforeShrinkTop, afterShrinkTop, beforeShrinkScrollTop, afterShrinkScrollTop,
        absorbedBuffer, leakedScrollsAfterShrink, afterRegrowBuffer, afterRegrowTop,
        bufBeforeManualClear, bufAfterManualClear,
        bufBeforeUp, bufAfterUp, topBeforeDecay, topAfterDecay
      };
    })()`);

      assert.equal(res.upgradedDisplay, "inline", "隐式文件链接必须保持 display: inline 自然折行");
      assert.equal(res.upgradedCodeFont, res.beforeCodeFont, "隐式代码路径升级后必须继承用户自定义 --code-font-family");
      assert.equal(res.upgradedCodeWeight, res.beforeCodeWeight, "隐式代码路径升级后必须继承用户自定义 --code-font-weight");
      assert.equal(res.upgradedLabel, "crates/elves-harness/src/remote_access/history_projection.rs:128", "隐式文件链接必须保留完整原路径文本不缩短为基名");
      assert.ok(
        Math.abs(res.afterPathHeight - res.beforePathHeight) <= 4,
        `隐式路径定态前后段落高度不得发生整行坍缩：before=${res.beforePathHeight}, after=${res.afterPathHeight}`,
      );
      assert.ok(
        res.beforeShrinkParaH > res.afterShrinkParaH + 10,
        `测试夹具应制造真实 2 行→1 行高度收缩：before=${res.beforeShrinkParaH}, after=${res.afterShrinkParaH}`,
      );
      assert.ok(res.absorbedBuffer > 10, `底部缓冲应吸收收缩量，实际=${res.absorbedBuffer}`);
      assert.equal(
        res.leakedScrollsAfterShrink,
        0,
        `收缩吸收并恢复原 scrollTop 后，浏览器中间 clamp 排队的异步 scroll 必须被抑制不得泄漏，实际泄漏=${res.leakedScrollsAfterShrink}`,
      );
      assert.equal(
        res.afterShrinkTop,
        res.beforeShrinkTop,
        `2 行→1 行收缩后上方消息视觉位置必须纹丝不动：before=${res.beforeShrinkTop}, after=${res.afterShrinkTop}`,
      );
      assert.equal(
        res.afterShrinkScrollTop,
        res.beforeShrinkScrollTop,
        `2 行→1 行收缩后 scrollTop 必须保持不变：before=${res.beforeShrinkScrollTop}, after=${res.afterShrinkScrollTop}`,
      );
      assert.equal(res.afterRegrowBuffer, 0, "内容重新长回两行时应完全消费底部缓冲");
      assert.equal(res.afterRegrowTop, res.beforeShrinkTop, "重新长回两行后上方消息依然零跳动");
      assert.ok(
        res.bufBeforeManualClear > 10 && res.bufAfterManualClear === 0,
        `allowShrinkAbsorb: false 必须立即清零此前已累积的底部缓冲：before=${res.bufBeforeManualClear}, after=${res.bufAfterManualClear}`,
      );
      assert.ok(res.bufBeforeUp > 0 && res.bufAfterUp === 0, "真实 onscroll 向上滚动超出缓冲后应自动裁减归零");
      assert.equal(res.topAfterDecay, res.topBeforeDecay + 80, "上滑 80px 并自动裁减视口外缓冲后，上方消息应仅精确下移用户滚动的 80px");
      assert.equal(cdp.exceptions.length, 0, `真实浏览器验证不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
    } finally {
      await browser.close();
      await new Promise(resolve => server.close(resolve));
    }
  });

  test("真实浏览器验证：流式输出期间真实鼠标滚轮上滚立即退出贴底不被拉回，下滚回底后自然恢复跟随", async () => {
    assert.ok(sharedBrowser, "本机未找到 Edge/Chrome 浏览器可执行文件，无法执行真实 Chromium 验证");
    const { server, origin } = await startHarnessServer();
    const browser = await openIsolatedBrowserPage();
    const { cdp } = browser;
    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 1200,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.navigateAndWaitLoad(`${origin}/__test__/pane-dom-harness.html`);
      assert.equal(await cdp.eval("Boolean(window.__paneTest)"), true);

      // 在真实 createSessionPanel 面板中构建可滚动消息列表 + 嵌套可滚动代码块，并持续以 16ms 模拟流式吐字增长
      const setup = await cdp.eval(`(async () => {
      const { createSessionPanel } = await import("/features/conversation/conversation-pane.js");
      const { noteScrollShrinkBaseline, settleScrollAfterContentChange } = await import("/markdown.js");
      const host = document.createElement("div");
      host.style.cssText = "position:fixed;inset:0;z-index:9999;background:#fff;display:flex;flex-direction:column";
      const messages = document.createElement("div");
      messages.className = "messages";
      messages.style.cssText = "flex:1;min-height:0;overflow:auto;height:400px;max-height:400px;padding:16px;box-sizing:border-box";
      const scrollBtn = document.createElement("button");
      scrollBtn.type = "button";
      scrollBtn.hidden = true;
      host.append(messages, scrollBtn);
      document.body.append(host);

      const pane = createSessionPanel({
        mode: "side",
        paneId: "wheel-follow-test",
        attachElements: { root: host, messages, scrollToBottom: scrollBtn },
        threadId: "thread-wheel-stream",
        capabilities: { writable: false, poll: false, readReceipts: false },
        callbacks: {}
      });
      pane.setVisible(true);

      // 填充初始长对话（含一个可纵向滚动的内层代码块）
      for (let i = 0; i < 18; i++) {
        const p = document.createElement("p");
        p.style.cssText = "margin:0 0 18px;line-height:24px;font-size:14px";
        p.textContent = "历史消息第 " + i + " 行，用于支撑纵向滚动测试。";
        messages.append(p);
      }
      const nestedPre = document.createElement("pre");
      nestedPre.id = "nested-scroll-pre";
      nestedPre.style.cssText = "height:120px;overflow-y:auto;margin:0 0 18px;padding:8px;border:1px solid #ccc;font-size:13px;line-height:20px";
      nestedPre.textContent = Array.from({ length: 24 }, (_, idx) => "code line " + idx).join("\\n");
      messages.append(nestedPre);
      nestedPre.scrollTop = nestedPre.scrollHeight;

      const live = document.createElement("div");
      live.id = "live-stream-box";
      live.style.cssText = "line-height:24px;font-size:14px";
      live.textContent = "流式输出开始…";
      messages.append(live);

      messages.scrollTop = messages.scrollHeight;
      pane.setHistoryScrollTop(messages.scrollTop);
      pane.setFollowMessages(true);

      let ticks = 0;
      let streaming = true;
      const runTick = () => {
        if (!streaming) return;
        ticks += 1;
        const follow = pane.state.followMessages;
        const oldTop = messages.scrollTop;
        const base = follow ? noteScrollShrinkBaseline(messages) : null;
        // 模拟高频 16ms 吐字：偶数帧同行追加字符（不增高），奇数帧换行增高 24px
        if (ticks % 2 === 1 || !live.lastElementChild) {
          const line = document.createElement("div");
          line.textContent = "流式新增第 " + ticks + " 行内容持续输出中";
          live.append(line);
        } else {
          live.lastElementChild.textContent += "…";
        }
        if (follow) {
          const mutated = settleScrollAfterContentChange(messages, base, { follow: true, allowAbsorb: true });
          pane.widthAnchor?.noteProgrammaticScroll?.(messages, oldTop, { force: mutated });
          pane.setHistoryScrollTop(messages.scrollTop);
        }
      };
      const timer = setInterval(runTick, 16);
      window.__wheelTest = {
        pane, messages, nestedPre,
        stop: () => { streaming = false; clearInterval(timer); },
        dispose: () => { streaming = false; clearInterval(timer); pane.dispose(); host.remove(); },
        snapshot: () => ({
          ticks,
          followMessages: pane.state.followMessages,
          scrollTop: Math.round(messages.scrollTop),
          maxScrollTop: Math.round(messages.scrollHeight - messages.clientHeight),
          distanceFromBottom: Math.round(messages.scrollHeight - messages.scrollTop - messages.clientHeight),
          nestedScrollTop: Math.round(nestedPre.scrollTop)
        })
      };
      const mRect = messages.getBoundingClientRect();
      const nRect = nestedPre.getBoundingClientRect();
      return {
        msgPoint: { x: Math.round(mRect.left + mRect.width / 2), y: Math.round(mRect.top + 80) },
        nestedPoint: { x: Math.round(nRect.left + nRect.width / 2), y: Math.round(nRect.top + nRect.height / 2) },
        nestedVisible: nRect.top >= mRect.top && nRect.bottom <= mRect.bottom
      };
    })()`);

      // 先等待数帧确认流式输出正在自动贴底跟随
      const beforeWheel = await waitForCondition(cdp, `(() => { const s = window.__wheelTest.snapshot(); return s.ticks >= 3 ? s : null; })()`);
      assert.equal(beforeWheel.followMessages, true, "流式启动初期应处于自动贴底跟随");
      assert.ok(beforeWheel.distanceFromBottom <= 4, `流式初期应紧贴底部，实际距底=${beforeWheel.distanceFromBottom}`);

      // 1) 在仍可内部上滚的嵌套 <pre> 上用真实鼠标滚轮上滚，不得误退外层会话贴底跟随（显式断言命中，禁止静默跳过）
      const nestedBox = await cdp.eval(`(() => {
      const m = window.__wheelTest.messages.getBoundingClientRect();
      const n = window.__wheelTest.nestedPre.getBoundingClientRect();
      return {
        visible: n.top >= m.top + 24 && n.bottom <= m.bottom - 4,
        x: Math.round(n.left + n.width / 2),
        y: Math.round(n.top + n.height / 2),
        beforeNestedTop: Math.round(window.__wheelTest.nestedPre.scrollTop)
      };
    })()`);
      assert.ok(nestedBox.visible && nestedBox.beforeNestedTop > 10, `嵌套可滚代码块应处于可视区域且可向上滚动: ${JSON.stringify(nestedBox)}`);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: nestedBox.x,
        y: nestedBox.y,
        deltaX: 0,
        deltaY: -40,
      });
      const afterNested = await waitForCondition(
        cdp,
        `(() => {
        const s = window.__wheelTest.snapshot();
        return s.nestedScrollTop < ${nestedBox.beforeNestedTop} && s.ticks >= ${beforeWheel.ticks + 2} ? s : null;
      })()`,
      );
      assert.equal(afterNested.followMessages, true, `鼠标在仍可内部上滚的代码块内滚动时，外层会话应继续保持自动跟随: ${JSON.stringify(afterNested)}`);
      assert.ok(afterNested.nestedScrollTop < nestedBox.beforeNestedTop, "内层代码块自身应响应滚轮向上滚动");

      // 2) 在普通流式正文区域（非嵌套可滚容器）派发真实鼠标滚轮小幅上滚（仅 -60px，远小于旧 100px 阈值！）
      const livePoint = await cdp.eval(`(() => {
      const m = window.__wheelTest.messages.getBoundingClientRect();
      return { x: Math.round(m.left + m.width / 2), y: Math.round(m.bottom - 30) };
    })()`);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: livePoint.x,
        y: livePoint.y,
        deltaX: 0,
        deltaY: -60,
      });
      await waitForCondition(
        cdp,
        `(() => {
          const s = window.__wheelTest.snapshot();
          return s.followMessages === false && s.distanceFromBottom >= 50;
        })()`,
      );
      await waitForCondition(
        cdp,
        `(async () => {
          const m = window.__wheelTest.messages;
          const t1 = Math.round(m.scrollTop);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const t2 = Math.round(m.scrollTop);
          return t1 === t2 && m.scrollHeight - t2 - m.clientHeight >= 50;
        })()`,
      );
      const rightAfterWheelUp = await cdp.eval(`window.__wheelTest.snapshot()`);
      assert.equal(rightAfterWheelUp.followMessages, false, `小幅鼠标滚轮上滚后必须立即退出贴底跟随: ${JSON.stringify(rightAfterWheelUp)}`);

      // 3) 继续流式输出产生 10+ 行、>150px 新内容，验证页面绝不自动拉回底部
      const afterMoreStreaming = await waitForCondition(
        cdp,
        `(() => {
        const s = window.__wheelTest.snapshot();
        return s.ticks >= ${rightAfterWheelUp.ticks + 10} && s.distanceFromBottom > 150 ? s : null;
      })()`,
      );
      assert.equal(afterMoreStreaming.followMessages, false, "后续持续流式输出期间必须保持非跟随状态");
      assert.ok(afterMoreStreaming.ticks >= rightAfterWheelUp.ticks + 6, "期间应有持续流式新行写入");
      assert.ok(
        Math.abs(afterMoreStreaming.scrollTop - rightAfterWheelUp.scrollTop) <= 4,
        `手动上滚后页面不得被流式输出拉回底部：afterWheel=${rightAfterWheelUp.scrollTop}, afterStream=${afterMoreStreaming.scrollTop}, max=${afterMoreStreaming.maxScrollTop}`,
      );
      assert.ok(afterMoreStreaming.distanceFromBottom > 150, `新内容应自然生长在视口下方而非拉动视口，当前距底=${afterMoreStreaming.distanceFromBottom}`);

      // 4) 向下小幅滚动但仍距底 > 24px，不得提前触发自动贴底
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: livePoint.x,
        y: livePoint.y,
        deltaX: 0,
        deltaY: 60,
      });
      const midDown = await waitForCondition(
        cdp,
        `(() => {
        const s = window.__wheelTest.snapshot();
        return s.scrollTop > ${afterMoreStreaming.scrollTop} && s.ticks >= ${afterMoreStreaming.ticks + 2} ? s : null;
      })()`,
      );
      assert.equal(midDown.followMessages, false, `下滚后仍距底 ${midDown.distanceFromBottom}px (>24px) 时不得提前拉回底部`);

      // 5) 连续向下滚轮滚回真实底部（模拟真实用户把滚轮滚到底），验证自然恢复自动贴底跟随并继续跟随后续新行
      for (let i = 0; i < 6; i++) {
        const beforeStep = await cdp.eval(`window.__wheelTest.snapshot()`);
        if (beforeStep.followMessages) break;
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: livePoint.x,
          y: livePoint.y,
          deltaX: 0,
          deltaY: 600,
        });
        const snap = await waitForCondition(
          cdp,
          `(() => {
          const s = window.__wheelTest.snapshot();
          return s.followMessages || s.scrollTop > ${beforeStep.scrollTop} || s.distanceFromBottom <= 4 ? s : null;
        })()`,
        );
        if (snap.followMessages) break;
      }
      const backAtBottom = await cdp.eval(`window.__wheelTest.snapshot()`);
      assert.equal(backAtBottom.followMessages, true, `手动滚回真实底部后应自动恢复贴底跟随: ${JSON.stringify(backAtBottom)}`);
      const followingAgain = await waitForCondition(
        cdp,
        `(() => { const s = window.__wheelTest.snapshot(); return s.ticks >= ${backAtBottom.ticks + 4} ? s : null; })()`,
      );
      assert.equal(followingAgain.followMessages, true, "恢复贴底跟随后应持续保持跟随状态");
      assert.ok(followingAgain.ticks > backAtBottom.ticks + 2, "恢复跟随后应有新的流式输出继续追加");
      assert.ok(followingAgain.distanceFromBottom <= 24, `恢复跟随后应持续紧贴最新内容，实际距底=${followingAgain.distanceFromBottom}`);

      await cdp.eval(`window.__wheelTest.dispose()`);
      assert.equal(cdp.exceptions.length, 0, `真实浏览器验证不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
    } finally {
      await browser.close();
      await new Promise(resolve => server.close(resolve));
    }
  });
});
