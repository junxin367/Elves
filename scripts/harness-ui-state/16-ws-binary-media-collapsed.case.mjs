import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createMemoryStorage, flushMicrotasks } from "./fixtures.mjs";
import { createPopupMock, loadModules, mockModules } from "./modules.mjs";
import {
  createAttrTestNode,
  createDomOverrides,
  createDualChannelConfig,
  createIconOverrides,
  createMiniDom,
  createMiniDomGlobals,
  createNoopObserverClass,
  createSessionFilesMocks,
  createShellFixtureMocks,
  createTestMarkdown,
  initConnectedSession,
  realModuleWith,
  registerDefaultActions,
} from "./r30-media-stream-fixture.mjs";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { withHarnessMocks } from "../harness-esm-loader.mjs";
import { defaultSharedSettings } from "../../assets/harness/features/settings/shared-state.js";
import { renderMessageActions } from "../../assets/harness/features/messages/message-actions.js";
import { renderTurnErrorNotice } from "../../assets/harness/features/conversation/turn-error.js";
import { blockF5Shortcut, installInputModalityAndF5Guards, isKeyboardNavigationKey, markPointerModality } from "../../assets/harness/ui/text-context-menu.js";

const noop = () => {};
const asyncNoop = async () => {};

function createWorkspacePreviewMocks16(dom, { closeActiveMediaPreviews = noop, safeInlineImageSource, onOpenImagePreview }) {
  return mockModules(["imageZoom", "mediaMenu"], {
    attachments: {
      bindMediaPreviewDismiss: () => noop,
      closeActiveMediaPreviews,
      fitMediaPreview: () => ({ resize: noop, update: noop, dispose: noop }),
      mediaPreviewContainsPoint: () => false,
      openVideoPreview: () => ({ close: noop }),
      safeInlineImageSource,
    },
    channels: {
      activateRemoteChannels: noop,
      clearRemoteChannels: noop,
      requestRemote: async () => ({
        transport: "desktop",
        device: { id: "dev-1", createdAtMs: 1 },
        capabilities: {},
      }),
    },
    platform: { desktopWindowBridge: () => ({ openPreview: asyncNoop }) },
    icons: createIconOverrides(dom.makeEl),
    popup: createPopupMock({ activePopup: null }),
    textContextMenu: {
      installTextContextMenu: noop,
      blockF5Shortcut,
      installInputModalityAndF5Guards,
      isKeyboardNavigationKey,
      markPointerModality,
    },
    sessionTools: {
      mountWorkspacePreview: opts => {
        onOpenImagePreview(opts.openImagePreview);
        return { dispose: noop };
      },
    },
  });
}

function createMediaStateMocks16(
  dom,
  { closePopup = noop, closeActiveMediaPreviews = noop, activePopup = null, safeInlineImageSource = s => s, renderMermaidBlocks = noop, sidePane = null } = {},
) {
  return mockModules(["imageZoom", "mediaMenu"], {
    attachments: {
      bindMediaPreviewDismiss: () => noop,
      closeActiveMediaPreviews,
      fitMediaPreview: () => ({ resize: noop, update: noop, dispose: noop }),
      mediaPreviewContainsPoint: () => false,
      safeInlineImageSource,
      setVideoPreviewObserver: noop,
    },
    channels: { remoteMediaUrl: s => s },
    localInputs: { desktopImagePattern: /^\/api\/(?:desktop\/)?input-files\// },
    markdown: { renderMermaidBlocks, withStableMessageLayout: (_r, fn) => fn?.() },
    dom: createDomOverrides(dom.makeEl, dom.document),
    icons: createIconOverrides(dom.makeEl),
    popup: createPopupMock({ activePopup, closePopup }),
    coreState: { getPageLeaving: () => false, session: { device: { id: "dev-1" } } },
    paneRegistry: {
      conversationPaneFromNode: () => sidePane,
      getMainConversationPane: () => null,
      getSideConversationPanes: () => (sidePane ? [sidePane] : []),
      readMainSessionState: () => ({ selectionVersion: 1, followMessages: false }),
    },
    capabilities: { privateInputScope: () => "dev-1" },
    related: { rememberTransientHistory: noop },
    shellState: { composerScroll: null, messagesWidthAnchor: null },
  });
}

function buildBinaryGzipFrame(gzipSync, payloadBytes, declaredLen = payloadBytes.byteLength, magic = 0x7a, kind = 0x01) {
  const gz = gzipSync(payloadBytes);
  const out = new Uint8Array(6 + gz.byteLength);
  out[0] = magic;
  out[1] = kind;
  new DataView(out.buffer).setUint32(2, declaredLen, true);
  out.set(gz, 6);
  return out.buffer;
}

async function withFakeWsChannelEnv(channelsMod, { origin = "http://127.0.0.1:45223", fetchImpl } = {}, run) {
  const origWs = globalThis.WebSocket;
  const origDoc = globalThis.document;
  const origLoc = globalThis.location;
  const origNav = globalThis.navigator;
  const origFetch = globalThis.fetch;
  const sockets = [];
  class FakeWs {
    constructor(url, protocols) {
      this.url = String(url);
      this.protocols = protocols;
      this.readyState = 0;
      this.binaryType = "blob";
      this.sent = [];
      sockets.push(this);
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
    addEventListener() {}
  }
  globalThis.WebSocket = FakeWs;
  globalThis.document = { hidden: false, addEventListener: noop, removeEventListener: noop };
  globalThis.location = { origin, pathname: "/" };
  Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
  if (fetchImpl) globalThis.fetch = fetchImpl;
  const streams = [];
  const trackStream = stream => {
    streams.push(stream);
    return stream;
  };
  try {
    return await run({ sockets, trackStream });
  } finally {
    for (const s of streams) s?.close?.();
    channelsMod.clearRemoteChannels();
    globalThis.WebSocket = origWs;
    globalThis.document = origDoc;
    globalThis.location = origLoc;
    Object.defineProperty(globalThis, "navigator", { value: origNav, configurable: true });
    if (fetchImpl) globalThis.fetch = origFetch;
  }
}

async function verifyFilePreviewVideoRelease() {
  const origDoc = globalThis.document;
  const origRO = globalThis.ResizeObserver;
  const origMO = globalThis.MutationObserver;
  const origFetch = globalThis.fetch;
  try {
    const dom = createMiniDom({ rect: { left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360 }, defaultClientHeight: 360 });
    const observers = [];
    const origCreate = dom.document.createElement;
    dom.document.createElement = tag => {
      const el = origCreate(tag);
      el.clientWidth = 640;
      el.duration = 120;
      el.videoWidth = 1280;
      el.videoHeight = 720;
      el.muted = false;
      el.volume = 1;
      el.preload = "none";
      el.value = "0";
      el.max = "1";
      el.loadCalls = 0;
      el.pauseCalls = 0;
      el.removeSrcCalls = 0;
      const origRemoveAttr = el.removeAttribute;
      el.removeAttribute = k => {
        if (k === "src") el.removeSrcCalls++;
        origRemoveAttr(k);
      };
      el.pause = () => {
        el.paused = true;
        el.pauseCalls++;
      };
      el.load = () => {
        el.loadCalls++;
      };
      return el;
    };
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    globalThis.document = dom.document;
    globalThis.ResizeObserver = createNoopObserverClass();
    globalThis.MutationObserver = class {
      constructor(cb) {
        this.cb = cb;
        this.targets = [];
        observers.push(this);
      }
      observe(el) {
        this.targets.push(el);
      }
      disconnect() {
        this.targets = [];
      }
    };
    globalThis.fetch = async () => ({ ok: true, status: 200 });

    const fpMod = await import(`../../assets/harness/file-preview.js?stage1r1=${Date.now()}`);
    const popupCalls = [];
    let popupBehavior = (_trigger, _res, _poster, _title, opts) => {
      const handle = {
        closed: false,
        close() {
          this.closed = true;
          opts.onStop?.(33);
          opts.onClose?.();
        },
      };
      popupCalls.push({ opts, handle });
      dom.document.body.classList.add("modal-open");
      queueMicrotask(() => {
        for (const obs of observers) if (obs.targets.includes(dom.document.body)) obs.cb([{ target: dom.document.body, attributeName: "class" }]);
      });
      return handle;
    };
    const view = {};
    const mediaSpec = {
      kind: "media",
      mime: "video/mp4",
      path: "demo.mp4",
      resource: `/api/workspace/media/${"a".repeat(64)}`,
      poster: `/api/workspace/media/${"a".repeat(64)}/poster`,
      fileVersion: "b".repeat(64),
      width: 1280,
      height: 720,
      duration: 120,
    };
    const disposeMedia = fpMod.mountFileMedia(mediaSpec, host, view, noop, (...a) => popupBehavior(...a));
    const videoEl = host.querySelector("video");
    const expandBtn = host.querySelector(".file-video-expand");
    assert.ok(videoEl && expandBtn, "应渲染视频元素与全屏按钮");
    assert.equal(videoEl.src, mediaSpec.resource);

    videoEl.readyState = 4;
    videoEl.currentTime = 12;
    videoEl.paused = false;
    expandBtn.dispatchEvent({ type: "click" });
    assert.equal(videoEl.src, "", "点击全屏时必须立刻卸载页内 video src");
    assert.equal(popupCalls.length, 1);

    await Promise.resolve();
    await Promise.resolve();
    assert.equal(videoEl.src, "", "modal-open 触发祖先 MutationObserver 后不得重挂页内 video src");

    dom.document.dispatchEvent({ type: "visibilitychange" });
    assert.equal(videoEl.src, "", "弹窗打开期间 visibilitychange(visible) 不得重挂页内 video src");

    popupCalls[0].opts.onStop(33);
    popupCalls[0].opts.onClose();
    assert.equal(view.mediaTime, 33, "弹窗关闭应回写停止时间");
    assert.equal(videoEl.src, mediaSpec.resource, "弹窗关闭后应恢复页内 video src");

    popupBehavior = () => null;
    expandBtn.dispatchEvent({ type: "click" });
    assert.equal(videoEl.src, mediaSpec.resource, "openVideoPreview 返回 null 时必须恢复页内 video src");

    const handles = [];
    popupBehavior = (_t, _r, _p, _name, opts) => {
      const h = {
        closeCount: 0,
        opts,
        close() {
          this.closeCount++;
        },
      };
      handles.push(h);
      return h;
    };
    expandBtn.dispatchEvent({ type: "click" });
    assert.equal(videoEl.src, "");
    expandBtn.dispatchEvent({ type: "click" });
    assert.equal(handles.length, 2);
    assert.equal(handles[0].closeCount, 1);
    handles[0].opts.onClose();
    assert.equal(videoEl.src, "", "旧弹窗异步 onClose 不得误触发页内视频重载");
    disposeMedia.closePreview();
    assert.equal(handles[1].closeCount, 1, "旧弹窗 onClose 不得覆盖新弹窗句柄导致无法关闭");

    popupBehavior = (_t, _r, _p, _name, opts) => {
      const h = {
        closeCount: 0,
        close() {
          this.closeCount++;
        },
      };
      opts.onStop?.(44);
      opts.onClose?.();
      return h;
    };
    expandBtn.dispatchEvent({ type: "click" });
    assert.equal(view.mediaTime, 44);
    assert.equal(videoEl.src, mediaSpec.resource, "openVideoPreview 内部同步触发 onClose 时必须在 finally 恢复页内 video src");

    let orphanHandle = null;
    popupBehavior = () => {
      orphanHandle = {
        closeCount: 0,
        close() {
          this.closeCount++;
        },
      };
      host.hidden = true;
      for (const obs of observers) if (obs.targets.includes(host)) obs.cb([{ target: host, attributeName: "hidden" }]);
      return orphanHandle;
    };
    expandBtn.dispatchEvent({ type: "click" });
    assert.equal(orphanHandle.closeCount, 1, "popupOpening 期间页签隐藏时必须在 finally 关闭孤儿弹窗句柄");
    assert.equal(videoEl.src, "", "隐藏页签不得恢复页内 video src");
    host.hidden = false;
    disposeMedia();
  } finally {
    globalThis.document = origDoc;
    globalThis.ResizeObserver = origRO;
    globalThis.MutationObserver = origMO;
    globalThis.fetch = origFetch;
  }
}

async function verifyShellAndWorkspaceReadOverWs(channelsMod) {
  const excludedList = channelsMod.measurementsExcludingOrigin("https://fast-secondary.shares.zrok.io", [
    { origin: "https://primary.example.com", status: "unavailable", milliseconds: null },
    { origin: "https://fast-secondary.shares.zrok.io", status: "ready", milliseconds: 20 },
  ]);
  assert.deepEqual(
    excludedList.excludedOrigins,
    ["https://fast-secondary.shares.zrok.io"],
    "measurementsExcludingOrigin 必须仅把本次显式排除源写入不可枚举 excludedOrigins",
  );
  assert.equal(Object.keys(excludedList).includes("excludedOrigins"), false, "excludedOrigins 须为不可枚举属性");

  {
    const dom = createMiniDom();
    const domBySel = new Map();
    const getSel = sel => {
      if (!domBySel.has(sel)) {
        const el = dom.makeEl("div");
        el.id = sel.replace(/^#/, "");
        domBySel.set(sel, el);
      }
      return domBySel.get(sel);
    };
    let capturedToolsOpts = null;
    const markedUnavailable = [];
    const remoteCalls = [];
    const liveMeasurements = [
      { origin: "https://primary.example.com", status: "unavailable", milliseconds: null },
      { origin: "https://fast-secondary.shares.zrok.io", status: "ready", milliseconds: 20 },
      { origin: "https://backup.example.com", status: "ready", milliseconds: 80 },
    ];
    await withHarnessMocks(
      {
        ...(await createShellFixtureMocks({
          element: dom.makeEl,
          button: (t, _l, cb, c) => Object.assign(dom.makeEl("button", c, t), { onclick: cb }),
          getSel,
          mockSessionComposer: false,
          mockHistory: false,
          overrides: {
            diagnostics: { recordDiagnostic: noop, exportAndroidDiagnostics: noop, sendAndroidDiagnostics: asyncNoop },
            channels: await realModuleWith("channels.js", {
              measurementsExcludingOrigin: channelsMod.measurementsExcludingOrigin,
              prepareRemoteTunnelAccess: asyncNoop,
              remoteChannelRoutes: () => [],
              requestRemote: async (p, _o, _c, m) => {
                remoteCalls.push({ p, m });
                return { ok: true };
              },
            }),
            api: {
              api: async () => ({ ok: true }),
              operationErrorState: () => null,
              receiptResultState: () => null,
              promoteReadPriority: noop,
              readTurnIndex: async () => ({}),
              readTurnsAround: async () => ({}),
              hydrateToolOutput: async () => ({}),
            },
            openIn: {
              clientOpenInContext: () => ({}),
              applicationIcon: () => dom.makeEl("span"),
              mountWorkspaceOpenIn: () => ({ dispose: noop }),
              threadOpenInMenu: () => [],
              fileOpenInMenu: () => [],
              projectOpenInExplorer: asyncNoop,
            },
            connectionState: {
              remoteLoginClientId: () => "c1",
              connectionRtt: null,
              connectionLatencyRefresh: null,
              currentChannelMeasurements: () => liveMeasurements,
              markMessageChannelUnavailable: origin => markedUnavailable.push(origin),
            },
          },
        })),
        "features/session/lazy-session-tools.js": {
          mountLazySessionTools: opts => {
            capturedToolsOpts = opts;
            return new Proxy({ hasMobileOverlay: () => false }, { get: (t, p) => (p === "then" ? undefined : p in t ? t[p] : noop) });
          },
        },
      },
      async loader => {
        await registerDefaultActions(loader);
        await initConnectedSession(loader, { transport: "desktop", readOnly: false, device: { id: "dev-ws", createdAtMs: 1 }, capabilities: {} });
        const shellMod = await loader.importModule("features/shell.js");
        const appNode = dom.makeEl("div");
        dom.document.querySelector = sel => (sel === "#app" ? appNode : getSel(sel));
        shellMod.shell();
        assert.equal(capturedToolsOpts?.request?.readOverWs, true, "shell.js 必须为工作区 request 标记 readOverWs: true");
        await capturedToolsOpts.request("/api/workspace/files", {}, r => r, excludedList);
        assert.deepEqual(
          markedUnavailable,
          ["https://fast-secondary.shares.zrok.io"],
          "shell.js 工作区 request 必须仅标脏 measurementsOverride.excludedOrigins，不得误把陈旧 unavailable 项重标脏",
        );
        assert.equal(
          remoteCalls.at(-1)?.m?.find(item => item.origin === "https://fast-secondary.shares.zrok.io")?.status,
          "unavailable",
          "传给 requestRemote 的候选列表须已将失败次通道标为 unavailable",
        );
        assert.deepEqual(
          remoteCalls.at(-1)?.m?.excludedOrigins,
          ["https://fast-secondary.shares.zrok.io"],
          "传给 requestRemote 的候选列表须保留 excludedOrigins 排除标记",
        );
      },
      { globals: createMiniDomGlobals(dom) },
    );
  }

  {
    const dom = createMiniDom();
    const wsRpcCalls = [];
    const httpFileCalls = [];
    const fakeRev = "b".repeat(64);
    await withHarnessMocks(
      createSessionFilesMocks(dom, {
        channels: {
          isNetworkFailure: error => error instanceof TypeError,
          measurementsExcludingOrigin: (_o, l) => l || [],
          requestReadOverWs: async (action, body) => {
            wsRpcCalls.push({ action, body });
            if (action === "workspace/files") {
              return { status: 200, body: { ok: true, revision: fakeRev, root: "/repo", path: "", truncated: false, files: [] } };
            }
            return { status: 200, body: { ok: true, revision: fakeRev, root: "/repo", repositories: [{ path: "", root: "/repo" }], files: [] } };
          },
          requestRemote: async () => ({ ok: true }),
        },
      }),
      async loader => {
        const { mountSessionFiles } = await loader.importModule("session-files.js");
        const { createChangesStore } = await loader.importModule("session-tools/changes-store.js");
        const ws = dom.makeEl("div");
        const trig = dom.makeEl("button");
        dom.document.body.append(ws, trig);
        const customReq = Object.assign(
          async () => {
            httpFileCalls.push("files");
            return { ok: true, revision: fakeRev, root: "/repo", path: "", truncated: false, files: [] };
          },
          { readOverWs: true },
        );
        const filesView = mountSessionFiles({
          workspace: ws,
          trigger: trig,
          getContext: () => ({ deviceId: "dev-ws", cacheScope: "s1", threadId: "t-ws" }),
          request: customReq,
        });
        await filesView.open();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(
          wsRpcCalls.some(c => c.action === "workspace/files"),
          true,
          "session-files.js 在 request.readOverWs === true 时须优先走 requestReadOverWs",
        );
        assert.equal(httpFileCalls.length, 0, "WS 快车道命中后不应回落 HTTP");
        filesView.dispose();

        const customTransport = Object.assign(
          async () => {
            httpFileCalls.push("changes");
            return { ok: true, revision: fakeRev, root: "/repo", repositories: [], files: [] };
          },
          { readOverWs: true },
        );
        const store = createChangesStore({
          workspace: ws,
          getContext: () => ({ deviceId: "dev-ws", cacheScope: "s1", threadId: "t-ws", connected: true }),
          onUnauthorized: noop,
          cache: null,
          transport: customTransport,
          dom: {
            changesStatus: dom.makeEl("p"),
            fileList: dom.makeEl("div"),
            detail: dom.makeEl("div"),
            fileSearch: dom.makeEl("input"),
            refreshListButton: dom.makeEl("button"),
            refreshDetailButton: dom.makeEl("button"),
            rootLocation: { set: noop },
          },
          hooks: { clearDetailControls: noop, isDisposed: () => false, isOpened: () => true, isDetailVisible: () => false },
        });
        await store.request("/api/workspace/changes", { threadId: "t-ws" }, new AbortController().signal, store.currentContext());
        assert.equal(
          wsRpcCalls.some(c => c.action === "workspace/changes"),
          true,
          "changes-store.js 在 transport.readOverWs === true 时须优先走 requestReadOverWs",
        );
        store.dispose();
      },
      {
        globals: {
          document: dom.document,
          window: dom.window,
          location: dom.window.location,
          history: dom.window.history,
          matchMedia: dom.window.matchMedia,
          requestAnimationFrame: dom.window.requestAnimationFrame,
          cancelAnimationFrame: dom.window.cancelAnimationFrame,
        },
      },
    );
  }
}

async function verifyStage1DualChannelAndReadOverWs(channelsMod, gzipSync) {
  const fetchedUrls3 = [];
  await withFakeWsChannelEnv(
    channelsMod,
    {
      origin: "https://primary.example.com",
      fetchImpl: async url => {
        fetchedUrls3.push(String(url));
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "x-codex-channel-server": "55555555-5555-5555-5555-555555555555", "content-type": "application/json" }),
          json: async () => ({ ok: true }),
        };
      },
    },
    async ({ sockets: sockets3, trackStream }) => {
      channelsMod.applyChannelConfiguration(createDualChannelConfig());
      await channelsMod.requestRemote(
        "/api/settings/permissions",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ instanceId: "codex:local" }) },
        async r => r.json(),
      );
      assert.equal(fetchedUrls3.length, 1);
      assert.ok(
        fetchedUrls3[0].startsWith("https://primary.example.com/api/settings/permissions") || fetchedUrls3[0] === "/api/settings/permissions",
        `未放行次通道的 /api/settings/permissions 必须直走主通道而非次通道，实际请求：${fetchedUrls3[0]}`,
      );

      // (b) v1 (requestRoutingVersion=1) 次通道 WS 不发送 workspace/files
      channelsMod.applyChannelConfiguration(
        createDualChannelConfig({
          serverId: "66666666-6666-6666-6666-666666666666",
          token: "e".repeat(64),
          requestRoutingVersion: 1,
        }),
      );
      const s3 = trackStream(channelsMod.createChannelEventStream());
      await Promise.resolve();
      const wsV1 = sockets3.at(-1);
      wsV1.readyState = 1;
      wsV1.onopen();
      wsV1.onmessage({
        data: JSON.stringify({ method: "remote/streamReady", channelEpoch: "66666666-6666-6666-6666-666666666666", cursor: 0 }),
      });
      assert.equal(
        await channelsMod.requestReadOverWs("workspace/files", { threadId: "t1", path: "" }),
        null,
        "requestRoutingVersion=1 时次通道 WS 不应发送 workspace/files",
      );
      s3.close();

      // (c) 二进制帧解码成功后，业务监听器抛错不得误拆健康 WS
      channelsMod.clearRemoteChannels();
      const s4 = trackStream(channelsMod.createChannelEventStream());
      let wsClosedByError = false;
      const listenerDelivered = Promise.withResolvers();
      s4.onerror = () => {
        wsClosedByError = true;
      };
      s4.onmessage = () => {
        listenerDelivered.resolve();
        throw new Error("business-listener-boom");
      };
      await Promise.resolve();
      const wsHealthy = sockets3.at(-1);
      wsHealthy.readyState = 1;
      wsHealthy.onopen();
      wsHealthy.onmessage({
        data: buildBinaryGzipFrame(gzipSync, new TextEncoder().encode(JSON.stringify({ method: "remote/settingsChanged", pad: "z".repeat(5000) }))),
      });
      await listenerDelivered.promise;
      await flushMicrotasks();
      assert.equal(wsClosedByError, false, "业务监听异常不得被误判为 binary-frame-invalid 拆掉健康 WS");
      assert.equal(wsHealthy.readyState, 1, "健康 WS 在业务监听抛错后必须保持打开");
      s4.close();

      // (d) route-change 与在途异步二进制 remote/streamReady 竞态：旧 socketA 不得复活覆盖新 socketB 的 activeRpcChannel
      channelsMod.applyChannelConfiguration(
        createDualChannelConfig({
          serverId: "77777777-7777-7777-7777-777777777777",
          token: "f".repeat(64),
        }),
      );
      const s5 = trackStream(channelsMod.createChannelEventStream());
      await Promise.resolve();
      const socketA = sockets3.at(-1);
      assert.ok(socketA.url.startsWith("wss://fast-secondary.shares.zrok.io/"));
      socketA.readyState = 1;
      socketA.onopen();
      const readyBin = buildBinaryGzipFrame(
        gzipSync,
        new TextEncoder().encode(
          JSON.stringify({
            method: "remote/streamReady",
            channelEpoch: "77777777-7777-7777-7777-777777777777",
            cursor: 0,
            events: [],
            pad: "r".repeat(5000),
          }),
        ),
      );
      const OrigDecompressionStream = globalThis.DecompressionStream;
      const decompressionDone = Promise.withResolvers();
      globalThis.DecompressionStream = class {
        constructor(format) {
          const inner = new OrigDecompressionStream(format);
          const readable = inner.readable;
          const origGetReader = readable.getReader.bind(readable);
          readable.getReader = (...args) => {
            const reader = origGetReader(...args);
            const origRead = reader.read.bind(reader);
            reader.read = async () => {
              const result = await origRead();
              if (result.done) decompressionDone.resolve();
              return result;
            };
            return reader;
          };
          this.writable = inner.writable;
          this.readable = readable;
        }
      };
      try {
        socketA.onmessage({ data: readyBin });
        await Promise.resolve();
        channelsMod.setRemoteChannelMeasurements([
          { origin: "https://primary.example.com", status: "ready", milliseconds: 50 },
          { origin: "https://fast-secondary.shares.zrok.io", status: "unavailable", milliseconds: null },
        ]);
        const socketB = sockets3.at(-1);
        assert.ok(socketB !== socketA && socketB.url.startsWith("wss://primary.example.com/"), "切线后必须建立主通道 socketB");
        socketB.readyState = 1;
        socketB.onopen();
        await decompressionDone.promise;
        await flushMicrotasks();
        const rpcOnB = channelsMod.requestReadOverWs("workspace/files", { threadId: "t1", path: "" });
        assert.equal(socketB.sent.length, 1, "健康主通道 socketB 的 activeRpcChannel 不得被旧 socketA 迟到二进制帧顶掉");
        const sentOnB = JSON.parse(socketB.sent[0]);
        socketB.onmessage({ data: JSON.stringify({ method: "remote/rpcResult", id: sentOnB.id, status: 200, body: { ok: true, files: [] } }) });
        assert.equal((await rpcOnB).status, 200);
      } finally {
        globalThis.DecompressionStream = OrigDecompressionStream;
      }
      s5.close();

      await verifyShellAndWorkspaceReadOverWs(channelsMod);
    },
  );
}

test("阶段1扩展：WS 6字节二进制 gzip 解码与 Zip Bomb 拦截、FIFO 严格保序、次通道边界、api.js 扩展路由与视频全屏源释放", async () => {
  const { gzipSync } = await import("node:zlib");
  const channelsMod = await import(`../../assets/harness/channels.js?stage1=${Date.now()}`);

  // 1) 正常 6 字节二进制 gzip 帧解码还原
  const sampleObj = {
    method: "remote/rpcResult",
    id: "bin-1",
    status: 200,
    body: { ok: true, items: "中文数据".repeat(400) },
  };
  const sampleBytes = new TextEncoder().encode(JSON.stringify(sampleObj));
  const decoded = await channelsMod.decodeWsBinaryJsonFrame(buildBinaryGzipFrame(gzipSync, sampleBytes));
  assert.deepEqual(decoded, sampleObj, "6 字节头 gzip 二进制帧必须完整解码还原");

  // 2) Zip Bomb 拦截：声称 inflatedLen 小于真实解压流字节数必须立刻拒绝
  await assert.rejects(
    () => channelsMod.decodeWsBinaryJsonFrame(buildBinaryGzipFrame(gzipSync, sampleBytes, 16)),
    /ws-binary-frame-overflow/,
    "实际解压超过声明长度时必须触发 Zip Bomb 拦截",
  );
  await assert.rejects(
    () => channelsMod.decodeWsBinaryJsonFrame(buildBinaryGzipFrame(gzipSync, sampleBytes, 8 * 1024 * 1024 + 1)),
    /ws-binary-frame-invalid-length/,
    "超过 8 MiB 硬上限必须拒绝",
  );
  await assert.rejects(
    () => channelsMod.decodeWsBinaryJsonFrame(buildBinaryGzipFrame(gzipSync, sampleBytes, sampleBytes.byteLength, 0x79, 0x01)),
    /ws-binary-frame-invalid-header/,
  );
  await assert.rejects(
    () => channelsMod.decodeWsBinaryJsonFrame(buildBinaryGzipFrame(gzipSync, sampleBytes, sampleBytes.byteLength + 10)),
    /ws-binary-frame-length-mismatch/,
  );

  // 3-4) WS ?bin=1 协商 + FIFO 保序 + 坏帧断链 + 次通道门禁
  await withFakeWsChannelEnv(channelsMod, { origin: "http://127.0.0.1:45223" }, async ({ sockets: createdSockets, trackStream }) => {
    channelsMod.clearRemoteChannels();
    const stream = trackStream(channelsMod.createChannelEventStream());
    const received = [];
    const twoReceived = Promise.withResolvers();
    stream.onmessage = ev => {
      received.push(JSON.parse(ev.data));
      if (received.length >= 2) twoReceived.resolve();
    };
    await Promise.resolve();
    const ws = createdSockets[0];
    assert.ok(ws, "应建立 /api/events/ws 连接");
    assert.ok(ws.url.includes("bin=1"), "支持 DecompressionStream 时必须协商 bin=1");
    assert.equal(ws.binaryType, "arraybuffer", "WS 必须设置 binaryType='arraybuffer'");
    ws.readyState = 1;
    ws.onopen();

    const ev1 = { method: "remote/settingsChanged", seqMarker: 1, pad: "x".repeat(5000) };
    const ev2 = { method: "remote/heartbeat", seqMarker: 2 };
    ws.onmessage({ data: buildBinaryGzipFrame(gzipSync, new TextEncoder().encode(JSON.stringify(ev1))) });
    ws.onmessage({ data: JSON.stringify(ev2) });
    await twoReceived.promise;
    assert.deepEqual(
      received.map(item => item.method),
      ["remote/settingsChanged", "remote/heartbeat"],
      "异步解压二进制帧后紧跟的明文帧必须排队 FIFO，不得乱序超车",
    );

    const hangingRpc = channelsMod.requestReadOverWs("workspace/context", { projectId: "p1" });
    ws.onmessage({ data: new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0xff]).buffer });
    await assert.rejects(
      () => hangingRpc,
      err => err?.wsTransportUnavailable === true,
      "畸形二进制帧必须触发断链并将待定 RPC 回落 HTTP",
    );
    stream.close();

    // 4) 次通道 WS 对不支持的只读设置动作直接返回 null 回落主通道 HTTP，支持动作正常走 WS
    createdSockets.length = 0;
    channelsMod.applyChannelConfiguration(
      createDualChannelConfig({
        serverId: "44444444-4444-4444-4444-444444444444",
        token: "a".repeat(64),
        origins: ["http://127.0.0.1:45223", "https://secondary.shares.zrok.io"],
        measurements: [
          { origin: "http://127.0.0.1:45223", status: "ready", milliseconds: 400 },
          { origin: "https://secondary.shares.zrok.io", status: "ready", milliseconds: 30 },
        ],
      }),
    );
    const secStream = trackStream(channelsMod.createChannelEventStream());
    await Promise.resolve();
    const secWs = createdSockets[0];
    assert.ok(secWs, "应建立次通道 WS 连接");
    assert.ok(secWs.url.startsWith("wss://secondary.shares.zrok.io/"), "应优先选择延迟更低的次通道 WS");
    secWs.readyState = 1;
    secWs.onopen();
    secWs.onmessage({
      data: JSON.stringify({ method: "remote/streamReady", channelEpoch: "44444444-4444-4444-4444-444444444444", cursor: 0 }),
    });
    assert.equal(
      await channelsMod.requestReadOverWs("settings/permissions", { instanceId: "codex:local" }),
      null,
      "次通道 WS 不应发送 channels::request_path 未放行的 settings/permissions",
    );
    assert.equal(
      await channelsMod.requestReadOverWs("settings/instance-api", { instanceId: "codex:local" }),
      null,
      "次通道 WS 不应发送桌面专属 settings/instance-api",
    );
    assert.equal(secWs.sent.length, 0, "被次通道门禁跳过的动作不得发出无意义的 WS 帧");
    const allowedSecRpc = channelsMod.requestReadOverWs("workspace/files", { threadId: "t1", path: "" });
    assert.equal(secWs.sent.length, 1, "放行的 workspace/files 应走次通道 WS");
    const sentSecFrame = JSON.parse(secWs.sent[0]);
    secWs.onmessage({ data: JSON.stringify({ method: "remote/rpcResult", id: sentSecFrame.id, status: 200, body: { ok: true, files: [] } }) });
    assert.equal((await allowedSecRpc).status, 200);
    secStream.close();
  });

  // 5) api.js 路由契约：/api/workspace/* 与只读 /api/settings/* 走 WS，写操作严禁走 WS
  const wsCalls = [];
  const httpCalls = [];
  await withHarnessMocks(
    mockModules(["diagnostics", "pwa", "coreActions", "capabilities", "connectionState", "deletionState"], {
      channels: {
        WORKSPACE_READ_ENDPOINT_BY_PATH: channelsMod.WORKSPACE_READ_ENDPOINT_BY_PATH,
        raceRemoteRead: async (...a) => {
          httpCalls.push(a[0]);
          return { ok: true };
        },
        requestRemote: async (p, _opts, consume) => {
          httpCalls.push(p);
          return consume({
            ok: true,
            status: 200,
            headers: { get: () => "application/json" },
            json: async () => ({ ok: true, via: "http" }),
          });
        },
        requestReadOverWs: async (action, payload) => {
          wsCalls.push({ action, payload });
          return { status: 200, body: { ok: true, via: "ws", action } };
        },
      },
      requestScheduler: {
        bumpReadMutationEpoch: noop,
        classifyApiPriority: () => 1,
        getReadMutationEpoch: () => 1,
        promoteScheduledSignal: noop,
        REQUEST_PRIORITY: { P0: 0, P1: 1, P2: 2, P3: 3 },
        runScheduledRequest: ({ signal, run }) => run(signal, null),
      },
      coreState: { session: { device: { id: "dev-stage1", createdAtMs: 1 } } },
    }),
    async loader => {
      const { api } = await loader.importModule("features/api.js");
      for (const [endpoint, body] of [
        ["/api/workspace/context", { projectId: "p1" }],
        ["/api/settings/shared", undefined],
        ["/api/settings/conversation-naming", undefined],
        ["/api/settings/prompt-optimization", undefined],
        ["/api/settings/environments", {}],
        ["/api/settings/permissions", { instanceId: "codex:local" }],
        ["/api/settings/instance-api", { instanceId: "codex:local", operation: "read" }],
      ]) {
        assert.equal((await api(endpoint, body)).via, "ws");
      }
      assert.deepEqual(
        wsCalls.map(c => c.action),
        [
          "workspace/context",
          "settings/shared",
          "settings/conversation-naming",
          "settings/prompt-optimization",
          "settings/environments",
          "settings/permissions",
          "settings/instance-api",
        ],
      );
      for (const [endpoint, body] of [
        ["/api/settings/permissions", { instanceId: "codex:local", operation: "save", settings: {} }],
        ["/api/settings/instructions", { instanceId: "codex:local", content: "abc" }],
        ["/api/settings/shared", { operation: "save", patch: {} }],
        ["/api/workspace/open-in", { threadId: "t1", target: "vscode" }],
      ]) {
        assert.equal((await api(endpoint, body)).via, "http");
      }
      assert.equal(wsCalls.length, 7, "任何写操作均不得路由至 Read-Over-WS");
    },
    { globals: { location: { pathname: "/" } } },
  );

  // 6) file-preview.js 真实 mountMedia 状态机验证
  await verifyFilePreviewVideoRelease();

  // 7) 双通道策略对齐回归 + shell.js / session-files.js / changes-store.js Read-Over-WS 接线
  await verifyStage1DualChannelAndReadOverWs(channelsMod, gzipSync);
});

function createSvgDomParserClass() {
  const SVG_NS = "http://www.w3.org/2000/svg";
  return class FakeDOMParser {
    parseFromString(markup) {
      if (markup.includes('onclick="alert(1)"')) {
        return {
          documentElement: {
            localName: "svg",
            namespaceURI: SVG_NS,
            attributes: [{ name: "onclick", localName: "onclick", value: "alert(1)" }],
            querySelectorAll: () => [],
          },
          querySelector: () => null,
        };
      }
      if (markup.includes('fill="url(https://evil.example/a.svg#g)"')) {
        const rect = {
          localName: "rect",
          namespaceURI: SVG_NS,
          attributes: [{ name: "fill", localName: "fill", value: "url(https://evil.example/a.svg#g)" }],
        };
        return { documentElement: { localName: "svg", namespaceURI: SVG_NS, attributes: [], querySelectorAll: () => [rect] }, querySelector: () => null };
      }
      if (markup.includes("http://www.w3.org/1999/xhtml")) {
        const meta = { localName: "meta", namespaceURI: "http://www.w3.org/1999/xhtml", attributes: [] };
        return { documentElement: { localName: "svg", namespaceURI: SVG_NS, attributes: [], querySelectorAll: () => [meta] }, querySelector: () => null };
      }
      const textNode = { localName: "text", namespaceURI: SVG_NS, attributes: [], textContent: "onClick=submit()" };
      return {
        documentElement: {
          localName: "svg",
          namespaceURI: SVG_NS,
          attributes: [{ name: "width", localName: "width", value: "200" }],
          querySelectorAll: () => [textNode],
        },
        querySelector: () => null,
      };
    }
  };
}

function verifyMermaidTriggerBehavior(createMarkdownRenderer, validUtf8Url) {
  const origDoc = globalThis.document;
  const origIO = globalThis.IntersectionObserver;
  const origWindow = globalThis.window;
  try {
    const dom = createMiniDom();
    dom.document.documentElement.dataset.theme = "light";
    globalThis.document = dom.document;
    globalThis.window = { ...origWindow };
    globalThis.IntersectionObserver = undefined;

    const renderer = createMarkdownRenderer({
      marked: { parse: s => s, parseInline: s => s },
      Marked: null,
      Renderer: class {},
      createDOMPurify: () => ({ addHook: noop, sanitize: s => s }),
    });

    const root = dom.makeEl("div", "messages");
    const block = dom.makeEl("div", "code-block mermaid-block");
    const header = dom.makeEl("div", "code-header");
    header.append(dom.makeEl("span", "", "mermaid"), dom.makeEl("button", "copy-code"));
    const pre = dom.makeEl("pre");
    pre.append(dom.makeEl("code", "", "flowchart TD\n  A[开始] --> B[结束]"));
    block.append(header, pre);
    root.append(block);

    const previews = [];
    renderer.renderMermaidBlocks(
      root,
      undefined,
      fn => fn(),
      (trigger, img) => previews.push({ trigger, img }),
    );
    const trigger = block.querySelector(".mermaid-diagram-trigger");
    const initialImg = block.querySelector(".mermaid-diagram");
    const toggle = block.querySelector(".mermaid-source-toggle");
    assert.ok(trigger, "Mermaid 图表应由原生 button.mermaid-diagram-trigger 包裹");
    assert.equal(trigger.getAttribute("aria-haspopup"), "dialog");
    assert.equal(trigger.getAttribute("aria-label"), "放大查看流程图");
    assert.equal(trigger.title || "", "", "流程图触发器不再设置原生 title，避免看图停顿时弹出默认提示框");
    assert.equal(trigger.hidden, true, "渲染就绪前应隐藏触发按钮");
    assert.equal(trigger.imageContextMenuBound, true, "正文流程图触发器应绑定右键复制菜单");

    trigger.onclick({ button: 0, preventDefault: noop });
    assert.equal(previews.length, 0, "图表未就绪前点击不得触发预览");

    const renderedImg = dom.makeEl("img", "mermaid-diagram");
    renderedImg.alt = "流程图";
    renderedImg.isDiagram = true;
    renderedImg.originalImageSource = validUtf8Url;
    renderedImg.src = validUtf8Url;
    initialImg.replaceWith(renderedImg);
    block.classList.add("mermaid-ready");
    pre.hidden = true;
    trigger.hidden = false;
    renderedImg.hidden = false;

    let prevented = false;
    trigger.onclick({
      button: 0,
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(previews.length, 1, "点击就绪流程图必须调用共享预览回调");
    assert.equal(previews[0].trigger, trigger);
    assert.equal(previews[0].img, renderedImg, "应传入替换后的最新图表 img 节点");

    toggle.onclick();
    assert.equal(pre.hidden, false);
    assert.equal(trigger.hidden, true, "切到源码视图时触发按钮必须同步隐藏");
    toggle.onclick();
    assert.equal(pre.hidden, true);
    assert.equal(trigger.hidden, false, "切回图表视图时触发按钮必须恢复显示");
  } finally {
    globalThis.document = origDoc;
    globalThis.IntersectionObserver = origIO;
    globalThis.window = origWindow;
  }
}

async function verifyMermaidSharedPreviewIntegration(validUtf8Url, safeInlineImageSource) {
  // 3.1 attachments.js openVideoPreview: 打开前互斥关闭在途预览，且其他弹窗仍打开时 onclose 不抢回焦点
  {
    const dom = createMiniDom();
    await withHarnessMocks(
      mockModules(["platform"], {
        channels: await realModuleWith("channels.js", { remoteMediaCandidates: p => [p], remoteMediaUrl: p => p }),
        icons: createIconOverrides(dom.makeEl),
      }),
      async loader => {
        const { openVideoPreview } = await loader.importModule("attachments.js");
        const existingImgDialog = dom.makeEl("dialog", "image-preview-dialog");
        existingImgDialog.id = "image-preview-dialog";
        existingImgDialog.showModal();
        dom.document.body.append(existingImgDialog);

        const trigger = dom.makeEl("button");
        dom.document.body.append(trigger);
        const videoSource = `/api/workspace/media/${"d".repeat(64)}`;
        const videoHandle = openVideoPreview(trigger, videoSource, null, "demo.mp4", noop, { autoplay: false });
        assert.equal(existingImgDialog.open, false, "openVideoPreview 打开前应互斥关闭已有活跃媒体弹窗");

        const anotherDialog = dom.makeEl("dialog");
        anotherDialog.showModal();
        dom.document.body.append(anotherDialog);
        dom.document.activeElement = null;
        const focusBefore = trigger.focusCalls;
        videoHandle.close();
        assert.equal(trigger.focusCalls, focusBefore, "视频弹窗异步 onclose 在其他弹窗已打开时不得抢回焦点");
        anotherDialog.close();
        anotherDialog.remove();

        const handle2 = openVideoPreview(trigger, videoSource, null, "demo.mp4", noop, { autoplay: false });
        dom.document.activeElement = null;
        handle2.close();
        assert.equal(trigger.focusCalls, focusBefore + 1, "无其他活跃弹窗时关闭视频弹窗应归还焦点");
      },
      {
        globals: createMiniDomGlobals(dom, {
          Image: function FakeImage() {
            return dom.makeEl("img");
          },
        }),
      },
    );
  }

  // 3.2 media-state.js: openImagePreview 关弹层+互斥关预览+标记 diagram+登记面板归属+onclose 焦点保护 + scheduleMermaidBlocks 主/侧双渲染
  {
    const dom = createMiniDom();
    let closePopupCalls = 0;
    let closeMediaCalls = 0;
    const notedDialogs = [];
    const mermaidRenderCalls = [];
    const mainMessages = dom.makeEl("div", "messages");
    mainMessages.id = "messages";
    const sideMessages = dom.makeEl("div", "messages");
    dom.document.body.append(mainMessages, sideMessages);
    const sidePane = {
      id: "side-1",
      visible: true,
      disposed: false,
      refs: { messages: sideMessages },
      state: { followMessages: false },
      noteOpenedMediaPreview: d => notedDialogs.push(d),
    };
    await withHarnessMocks(
      createMediaStateMocks16(dom, {
        activePopup: { trigger: dom.makeEl("button"), node: dom.makeEl("div") },
        closePopup: () => {
          closePopupCalls += 1;
        },
        closeActiveMediaPreviews: () => {
          closeMediaCalls += 1;
        },
        safeInlineImageSource,
        renderMermaidBlocks: (root, _onDone, _withLayout, onPreview) => mermaidRenderCalls.push({ root, onPreview }),
        sidePane,
      }),
      async loader => {
        const mediaStateMod = await loader.importModule("features/messages/media-state.js");
        const trigger = dom.makeEl("button");
        dom.document.body.append(trigger);
        const handle = mediaStateMod.openImagePreview(trigger, { isDiagram: true, alt: "流程图", originalImageSource: validUtf8Url });
        assert.equal(closePopupCalls, 1, "openImagePreview 打开前应清理活跃弹层");
        assert.equal(closeMediaCalls, 1, "openImagePreview 打开前应互斥关闭全部在途媒体弹窗");
        assert.equal(notedDialogs.length, 1, "同文档侧边会话面板须登记精确 dialog 归属");
        const img = notedDialogs[0].querySelector("img");
        assert.equal(img?.classList.contains("image-preview-diagram"), true, "弹窗内图表应附加 .image-preview-diagram 样式类");
        assert.equal(notedDialogs[0].querySelector(".image-preview-viewport")?.hasAttribute("title"), false, "主页面图片预览视口不得设置原生 title");

        const otherDlg = dom.makeEl("dialog");
        otherDlg.showModal();
        dom.document.body.append(otherDlg);
        dom.document.activeElement = null;
        const focusBefore = trigger.focusCalls;
        handle.close();
        assert.equal(trigger.focusCalls, focusBefore, "图片弹窗异步 onclose 在其他弹窗已打开时不得抢回焦点");
        otherDlg.close();
        otherDlg.remove();

        mediaStateMod.scheduleMermaidBlocks();
        await Promise.resolve();
        assert.equal(mermaidRenderCalls.length, 2, "scheduleMermaidBlocks 必须同时渲染主工作区与可见同文档侧边面板");
        assert.equal(mermaidRenderCalls[0].root, mainMessages);
        assert.equal(mermaidRenderCalls[0].onPreview, mediaStateMod.openImagePreview);
        assert.equal(mermaidRenderCalls[1].root, sideMessages);
        assert.equal(mermaidRenderCalls[1].onPreview, mediaStateMod.openImagePreview);
      },
      { globals: { document: dom.document, window: dom.window, getComputedStyle: dom.window.getComputedStyle } },
    );
  }

  // 3.3 session-files.js: 文件预览 Markdown 中的图表点击复用 openImagePreview 且随 dispose 关闭
  {
    const dom = createMiniDom();
    let capturedOnPreview = null;
    let diagramOpened = 0;
    let diagramClosed = 0;
    const fakeRev = "c".repeat(64);
    await withHarnessMocks(
      createSessionFilesMocks(dom, {
        attachments: { safeInlineImageSource },
        markdown: {
          bindLocalFileReferences: noop,
          markdown: t => t,
          releaseMermaidBlocks: noop,
          renderMermaidBlocks: (_root, _onDone, _withLayout, onPreview) => {
            capturedOnPreview = onPreview;
          },
          withStableMessageLayout: (_r, fn) => fn?.(),
        },
      }),
      async loader => {
        const { mountSessionFiles } = await loader.importModule("session-files.js");
        const ws = dom.makeEl("div");
        const trig = dom.makeEl("button");
        dom.document.body.append(ws, trig);
        const filesView = mountSessionFiles({
          workspace: ws,
          trigger: trig,
          getContext: () => ({ deviceId: "dev-1", cacheScope: "s1", threadId: "t-1" }),
          openImagePreview: () => {
            diagramOpened += 1;
            return {
              close: () => {
                diagramClosed += 1;
              },
            };
          },
          request: async () => ({
            ok: true,
            revision: fakeRev,
            root: "/repo",
            path: "README.md",
            truncated: false,
            kind: "text",
            text: "```mermaid\ngraph TD; A-->B;\n```",
          }),
        });
        await filesView.openFile("README.md");
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(typeof capturedOnPreview, "function", "文件预览 Markdown 必须向 renderMermaidBlocks 传入图表放大预览回调");
        capturedOnPreview(dom.makeEl("button"), { isDiagram: true, originalImageSource: validUtf8Url });
        assert.equal(diagramOpened, 1, "点击文件预览内 Mermaid 图表应复用共享 openImagePreview");
        filesView.dispose();
        assert.equal(diagramClosed, 1, "关闭/释放文件预览时必须同步关闭已打开的图表预览弹窗");
      },
      {
        globals: {
          document: dom.document,
          window: dom.window,
          location: dom.window.location,
          history: dom.window.history,
          matchMedia: dom.window.matchMedia,
          requestAnimationFrame: dom.window.requestAnimationFrame,
          cancelAnimationFrame: dom.window.cancelAnimationFrame,
          MutationObserver: createNoopObserverClass(),
        },
      },
    );
  }

  // 3.4 workspace-preview.js: 独立文件预览窗互斥关闭在途媒体弹窗、为流程图加 .image-preview-diagram 且不设 viewport.title
  {
    const dom = createMiniDom();
    let closeMediaCalls = 0;
    let capturedPreviewImage = null;
    const host = dom.makeEl("div");
    host.id = "file-preview";
    dom.document.body.append(host);
    const previewUrl = new URL("http://127.0.0.1:45223/file-preview.html#kind=file&path=README.md&threadId=t-1");
    await withHarnessMocks(
      createWorkspacePreviewMocks16(dom, {
        closeActiveMediaPreviews: () => {
          closeMediaCalls += 1;
        },
        safeInlineImageSource,
        onOpenImagePreview: fn => {
          capturedPreviewImage = fn;
        },
      }),
      async loader => {
        await loader.importModule("workspace-preview.js");
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(typeof capturedPreviewImage, "function", "独立文件预览页应将 previewImage 传给 mountWorkspacePreview");
        capturedPreviewImage(null, { isDiagram: true, alt: "流程图", originalImageSource: validUtf8Url });
        assert.equal(closeMediaCalls, 1, "独立文件预览窗打开图片/流程图时应按 [open] 互斥关闭在途弹窗");
        const dlg = dom.document.querySelector("#image-preview-dialog");
        assert.ok(dlg, "独立文件预览窗应挂载 #image-preview-dialog");
        assert.equal(dlg.querySelector("img")?.classList.contains("image-preview-diagram"), true, "独立文件预览窗应为流程图添加 .image-preview-diagram");
        assert.equal(dlg.querySelector(".image-preview-viewport")?.hasAttribute("title"), false, "独立预览窗图片视口不得设置原生 title");
        dlg.close();
      },
      {
        globals: {
          document: dom.document,
          window: dom.window,
          location: previewUrl,
          localStorage: createMemoryStorage(),
          getComputedStyle: dom.window.getComputedStyle,
          CSS: { supports: () => true },
        },
      },
    );
  }
}

test("会话流程图与 Mermaid 图表点击放大：安全 SVG 校验、触发器交互、主题换图与共享预览容器互斥", async () => {
  const { closeActiveMediaPreviews, safeInlineImageSource } = await import("../../assets/harness/attachments.js");
  const { createMarkdownRenderer } = await import("../../assets/harness/markdown-renderer.js");

  // 1) safeInlineImageSource({ allowSvg: true }) 支持 Mermaid 的 data:image/svg+xml;charset=utf-8,... 并拦住不安全 SVG
  const validFlowchartSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" width="240" height="120"><g><rect width="80" height="40"/><text>Step A</text></g></svg>';
  const validUtf8Url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(validFlowchartSvg)}`;
  assert.equal(safeInlineImageSource(validUtf8Url, { allowSvg: true }), validUtf8Url, "应放行 Mermaid 产出的合法 UTF-8 SVG data URL");
  assert.equal(safeInlineImageSource(validUtf8Url, { allowSvg: false }), null, "未显式开启 allowSvg 时仍不得放行 SVG");

  for (const unsafeSvg of [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"></svg>',
    '<?xml-stylesheet type="text/css" href="https://evil.example/a.css"?><svg xmlns="http://www.w3.org/2000/svg"></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>x</div></foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://evil.example"><rect/></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url(https://evil.example/a.css);</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>@imp/**/ort url(https://evil.example/a.css);</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:u/**/rl(https://evil.example/a.svg)}</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:\\75rl(https://evil.example/a.svg)}</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(/api/secret)"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil.example/a.svg#g)"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(https://evil.example/a.svg)"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><meta xmlns="http://www.w3.org/1999/xhtml" http-equiv="refresh" content="0;url=https://evil.example"/></svg>',
  ]) {
    assert.equal(
      safeInlineImageSource(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(unsafeSvg)}`, { allowSvg: true }),
      null,
      `必须拦截不安全 SVG：${unsafeSvg}`,
    );
  }

  const redosSvg = `<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(${" ".repeat(100_000)}x)"/></svg>`;
  const t0 = performance.now();
  assert.equal(
    safeInlineImageSource(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(redosSvg)}`, { allowSvg: true }),
    null,
    "超长空白畸形 url(...) 必须拦截",
  );
  assert.ok(performance.now() - t0 < 500, "SVG 校验必须是线性复杂度，不能触发 ReDoS");

  const internalUrlSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><path marker-end="url(#flowchart-v2-pointEnd)"/></svg>';
  const internalUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(internalUrlSvg)}`;
  assert.equal(safeInlineImageSource(internalUrl, { allowSvg: true }), internalUrl, "内部 # 锚点 url(#...) 必须放行");

  const origDOMParser = globalThis.DOMParser;
  try {
    globalThis.DOMParser = createSvgDomParserClass();
    const labelWithEq = '<svg xmlns="http://www.w3.org/2000/svg" width="200"><text>onClick=submit()</text></svg>';
    const labelUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(labelWithEq)}`;
    assert.equal(safeInlineImageSource(labelUrl, { allowSvg: true }), labelUrl, "DOMParser 路径下纯文本含 onClick= 不得被误杀");
    for (const [bad, msg] of [
      ['<svg xmlns="http://www.w3.org/2000/svg" onclick="alert(1)"></svg>', "真实 onclick 属性必须拦截"],
      ['<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil.example/a.svg#g)"/></svg>', "表现属性外部 url(...) 必须拦截"],
      ['<svg xmlns="http://www.w3.org/2000/svg"><meta xmlns="http://www.w3.org/1999/xhtml"/></svg>', "XHTML 异构命名空间节点必须拦截"],
    ]) {
      assert.equal(safeInlineImageSource(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(bad)}`, { allowSvg: true }), null, `DOMParser 路径下：${msg}`);
    }
  } finally {
    globalThis.DOMParser = origDOMParser;
  }

  // 1.5) closeActiveMediaPreviews 按 [open] 关闭所有在途预览，不被滞留的已关闭旧节点遮蔽
  const origDocForClose = globalThis.document;
  try {
    const mkDlg = (id, open) => ({
      id,
      open,
      closed: 0,
      close() {
        this.open = false;
        this.closed++;
      },
    });
    const closedLegacy = mkDlg("image-preview-dialog", false);
    const activeImage = mkDlg("image-preview-dialog", true);
    const activeVideo = mkDlg("video-preview-dialog", true);
    const pool = [closedLegacy, activeImage, activeVideo];
    globalThis.document = {
      querySelectorAll(sel) {
        assert.match(sel, /#image-preview-dialog\[open\]/, "互斥查询必须带 [open] 过滤");
        assert.match(sel, /#video-preview-dialog\[open\]/, "互斥查询必须带 [open] 过滤");
        return pool.filter(d => d.open);
      },
    };
    closeActiveMediaPreviews();
    assert.equal(closedLegacy.closed, 0, "已关闭旧节点不重复关闭");
    assert.equal(activeImage.closed, 1, "活跃图片弹窗必须关闭");
    assert.equal(activeVideo.closed, 1, "活跃视频弹窗必须关闭");
  } finally {
    globalThis.document = origDocForClose;
  }

  // 2) renderMermaidBlocks 触发器交互与源码/图表切换
  verifyMermaidTriggerBehavior(createMarkdownRenderer, validUtf8Url);

  // 3) attachments.js、media-state.js、session-files.js、workspace-preview.js 共享预览集成
  await verifyMermaidSharedPreviewIntegration(validUtf8Url, safeInlineImageSource);

  const sheet = loadHarnessCss();
  assert.equal(
    sheet.hasDeclaration(".mermaid-diagram-trigger", "cursor", "zoom-in", { media: null }),
    true,
    "流程图触发器应提供 zoom-in 光标与统一主题过渡令牌",
  );
  assert.equal(
    sheet.hasDeclaration(".mermaid-diagram-trigger", "transition", /var\(--duration-control-color,\s*var\(--duration-control\)\)/, { media: null }),
    true,
    "流程图触发器应提供 zoom-in 光标与统一主题过渡令牌",
  );
  assert.equal(
    sheet.hasDeclaration(".image-preview-panel", "padding", "8px 12px 10px", { media: null }),
    true,
    "图片预览容器顶部不再为关闭按钮单独占用 44px 行高",
  );
  assert.equal(
    sheet.hasDeclaration(".video-preview-panel", "padding", "8px 12px 10px", { media: null }),
    true,
    "视频预览容器顶部不再为关闭按钮单独占用 44px 行高",
  );
  assert.equal(sheet.hasDeclaration(".image-preview-close", "position", "absolute", { media: null }), true, "关闭按钮应以 z-index:3 叠放在预览区域右上角");
  assert.equal(sheet.hasDeclaration(".image-preview-close", "top", "12px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".image-preview-close", "right", "16px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".image-preview-close", "z-index", "3", { media: null }), true);
  assert.equal(
    sheet.hasDeclaration(".image-preview-image.image-preview-diagram", "background", "var(--bg)"),
    true,
    "深色遮罩弹窗内的流程图应叠加主题背景底色保证浅色模式下黑线可读",
  );
  for (const sel of ["#image-preview-dialog", "#video-preview-dialog"]) {
    assert.equal(sheet.hasDeclaration(sel, "position", "fixed"), true, "共享预览弹窗居中定位规则不得破坏");
    assert.equal(sheet.hasDeclaration(sel, "inset", "0"), true, "共享预览弹窗居中定位规则不得破坏");
  }
});

test("Markdown 表格与正文中的无属性 <br>/<br/> 渲染为换行，保留代码转义、用户普通提问字面与 XSS 防护", async () => {
  // 使用直通 sanitizer 验证 renderer.html 自身严格转义策略（生产环境再叠加 DOMPurify 双重防线）
  const renderer = await createTestMarkdown();

  // 1) 助手回复表格单元格中的 <br>/<br/>/<br />/<BR> 正常渲染为 <br>，反引号 `<br>` 保持原样代码
  const tableMd = [
    "| 入口 | Codex | Antigravity |",
    "| --- | --- | --- |",
    "| 压缩 | 新建：**显示但禁用**<br>已有：显示并可用 | 新建：**显示但禁用**（刚修复）<br/>已有：主会话显示并可用<br />支持 `<br>` 字面<BR>换行 |",
  ].join("\n");
  const tableHtml = renderer.markdown(tableMd);
  assert.match(tableHtml, /<strong>显示但禁用<\/strong><br>已有：显示并可用/, "表格单元格内 <br> 必须渲染为换行标签");
  assert.match(
    tableHtml,
    /（刚修复）<br>已有：主会话显示并可用<br>支持 <code>&lt;br&gt;<\/code> 字面<br>换行/,
    "表格内 <br/>/<br />/<BR> 应统一渲染为 <br>，反引号 `<br>` 必须保持转义文本",
  );
  assert.doesNotMatch(tableHtml, /&lt;br&gt;已有：/, "普通表格 <br> 不得再以转义纯文本显示");

  // markdownBlocks 流式分块入口复用同一 renderer，结果一致
  const blockHtml = renderer
    .markdownBlocks(tableMd)
    .blocks.map(b => b.renderHtml())
    .join("");
  assert.match(blockHtml, /<strong>显示但禁用<\/strong><br>已有：显示并可用/);

  // 2) 助手回复普通正文段落、列表与块级连续多行 <br>\n<br> 正常渲染为换行
  const bodyHtml = renderer.markdown("段落第一行<br>段落第二行\n\n- 列表一<br/>列表二\n\n<br>\n<br>\n\n尾段");
  assert.match(bodyHtml, /<p>段落第一行<br>段落第二行<\/p>/, "助手普通正文段落内 <br> 应渲染为换行");
  assert.match(bodyHtml, /<li>列表一<br>列表二<\/li>/, "助手列表项内 <br/> 应渲染为换行");
  assert.match(bodyHtml, /<br><br>/, "块级连续多行纯 <br> 应按次数输出 <br> 而不回退为转义文本");
  assert.doesNotMatch(bodyHtml, /&lt;br/, "助手正文中的合法无属性 <br> 不应转义");

  // 3) 安全边界：带属性 <br>、无空格斜杠/畸形绕过变体、危险标签及混合 HTML 仍必须严格转义
  const unsafeMd = '| 列 |\n| --- |\n| <br onclick="alert(1)"> <br/onclick=alert(1)> <br / onclick=1> <br//> <img src=x onerror=alert(1)> <div><br></div> |';
  const unsafeHtml = renderer.markdown(unsafeMd);
  const unsafeCell = unsafeHtml.match(/<td>([\s\S]*?)<\/td>/)?.[1] || "";
  assert.match(unsafeCell, /&lt;br onclick=&quot;alert\(1\)&quot;&gt;/, "带属性 <br> 必须继续转义");
  assert.match(unsafeCell, /&lt;br\/onclick=alert\(1\)&gt;/, "无空格斜杠属性变体 <br/onclick=...> 必须继续转义");
  assert.match(unsafeCell, /&lt;br \/ onclick=1&gt;/, "斜杠后附属性变体 <br / onclick=1> 必须继续转义");
  assert.match(unsafeCell, /&lt;br\/\/&gt;/, "双斜杠畸形标签 <br//> 必须继续转义");
  assert.match(unsafeCell, /&lt;img src=x onerror=alert\(1\)&gt;/, "原始 <img> 必须继续转义");
  assert.match(unsafeCell, /&lt;div&gt;<br>&lt;\/div&gt;/, "外层 <div> 必须转义，仅放行纯 <br>");
  assert.doesNotMatch(unsafeCell, /<(?:img|div|script)\b|<br\s+[^>]*>/i, "单元格内不得输出未转义的危险标签或带属性的 <br>");

  // 4) 文件引用标签、inline 标题与文件预览文档分支
  const fileLabelHtml = renderer.markdown("[说明<br>文字](src/app.js)");
  assert.match(fileLabelHtml, /说明&lt;br&gt;文字/, "文件引用标签内（inFileLabel）必须保留 <br> 转义");
  const inlineHtml = renderer.markdown("标题a<br>b", [], { inline: true });
  assert.match(inlineHtml, /标题a&lt;br&gt;b/, "inline 模式必须保持 <br> 转义");
  const fileDocHtml = renderer.markdown("文档段落<br>换行\n\n| 列 |\n| --- |\n| 项1<br/>项2 |", [], {
    fileDocument: true,
  });
  assert.match(fileDocHtml, /文档段落<br>换行/, "文件预览正文中的 <br> 应正常换行");
  assert.match(fileDocHtml, /项1<br>项2/, "文件预览表格中的 <br/> 应正常换行");

  // 5) 用户消息：普通提问保留字面，表格内 <br> 正常换行，且出表后 tableDepth 归零恢复转义
  const userAskHtml = renderer.markdown("会话内容里的表格内容有<br> 我怀疑是ai生成错误的", [], { userMessage: true });
  assert.match(userAskHtml, /&lt;br&gt;/, "用户普通消息提及 <br> 时应保留原文字显示");
  const userTableThenParaHtml = renderer.markdown("| A |\n| --- |\n| 行1<br>行2 |\n\n后续普通段落有<br>字面", [], {
    userMessage: true,
  });
  assert.match(userTableThenParaHtml, /<td>行1<br>行2<\/td>/, "用户消息中的 Markdown 表格单元格内 <br> 应正常换行");
  assert.match(userTableThenParaHtml, /<p>后续普通段落有&lt;br&gt;字面<\/p>/, "用户消息表格结束后 tableDepth 必须归零，后续段落恢复转义");
});

test("自动命名后台失败与待核对静默处理不弹 Toast，完成静默刷新，仅显式手动重新生成失败提示一次", async () => {
  const notices = [];
  let sidebarRefreshes = 0;
  let reloads = 0;
  await withHarnessMocks(
    mockModules(
      [
        "channels",
        "diagnostics",
        "menuParts",
        "approvalRequests",
        "approvalState",
        "modelCatalog",
        "optionsState",
        "skills",
        "scheduledMessage",
        "compaction",
        "historyState",
        "liveStore",
        "streamPacer",
        "pendingState",
        "receiptContext",
        "receiptRegistry",
        "transcript",
        "subagents",
        "sentDisplay",
        "connectionState",
        "connection",
        "instances",
        "relatedState",
        "related",
        "threadCache",
        "threadDisplay",
        "shellState",
        "deletionState",
        "threadDeletion",
      ],
      {
        button: { createButton: noop },
        dom: { element: noop },
        icons: { icon: noop },
        input: { createUnitInput: noop },
        select: { selectControl: noop },
        switch: { createSwitch: noop },
        notice: {
          notice(message, isError = false) {
            notices.push({ message, isError });
          },
        },
        dialog: { openSettingsPrompt: noop },
        coreActions: { saveSharedSettings: async () => ({}) },
        coreState: {
          session: {
            device: { id: "dev-naming" },
            readOnly: false,
            capabilities: { conversationNamingMessages: true },
          },
        },
        stores: { readCache: { remove: asyncNoop }, transcriptCache: { remove: noop } },
        sendState: { sending: false },
        eventSync: {
          scheduleSidebarRefresh() {
            sidebarRefreshes++;
          },
        },
        liveIngest: { ingestBackgroundThreadEvent: () => false },
        messageEdit: { applyMessageEditProgress: () => ({ applied: false }), consumeLocalEditRevertEcho: () => null },
        capabilities: { privateInputScope: () => "local" },
        sharedState: {
          sharedSettingsState: { ready: true, revision: 1, epoch: "naming-silent", settings: defaultSharedSettings() },
        },
        instanceSettingsCache: {
          settingsPageCache: () => ({ identity: id => id, peek: () => null, read: async () => ({}) }),
        },
        listState: { sidebarPriorityRefreshSuppressions: new Set() },
      },
    ),
    async loader => {
      const [paneRegistry, namingMod, eventsMod] = await loadModules(loader, ["paneRegistry", "conversationNaming", "events"]);
      paneRegistry.registerMainConversationPane({
        id: "main",
        mode: "main",
        disposed: false,
        threadId: "thread-active",
        state: { threadId: "thread-active" },
        handleBusEvent(packet) {
          if (packet?.kind === "reload") reloads++;
        },
      });
      const { receive } = eventsMod;

      // 1) 后台自动命名失败、待核对与无 manual 字段（兼容旧服务）经 events.js 派发均必须静默且不误刷
      receive({
        method: "remote/conversationNaming",
        params: {
          state: "failed",
          threadId: "thread-active",
          message: "自动命名未完成：命名结果为空或包含换行、格式字符",
        },
      });
      receive({
        method: "remote/conversationNaming",
        params: { state: "failed", manual: false, threadId: "thread-active", message: "自动命名未完成：超时" },
      });
      receive({
        method: "remote/conversationNaming",
        params: { state: "unknown", manual: false, threadId: "thread-active", message: "自动命名未完成：断流" },
      });
      namingMod.receiveConversationNaming(null);
      assert.deepEqual(notices, [], "后台自动命名失败与待核对不得弹出全局 Toast 提醒用户");
      assert.equal(sidebarRefreshes, 0);
      assert.equal(reloads, 0);

      // 2) 自动命名完成事件经 events.js 派发：静默刷新侧栏，仅命中当前会话时刷新标题且全程无 Toast
      receive({
        method: "remote/conversationNaming",
        params: { state: "completed", threadId: "thread-other", title: "其他会话标题" },
      });
      assert.equal(sidebarRefreshes, 1, "其他会话完成命名应静默刷新侧栏");
      assert.equal(reloads, 0, "非当前会话完成命名不应触发当前会话重载");
      receive({
        method: "remote/conversationNaming",
        params: { state: "completed", threadId: "thread-active", title: "修复 <br> 表格换行" },
      });
      assert.equal(sidebarRefreshes, 2, "当前会话完成命名应静默刷新侧栏");
      assert.equal(reloads, 1, "当前会话完成命名应静默刷新当前会话标题");
      assert.deepEqual(notices, [], "自动命名完成静默更新不应弹出 Toast");

      // 3) 仅当用户主动触发重命名弹窗中的重新生成/恢复自动命名（manual: true）立即失败时提示一次
      receive({
        method: "remote/conversationNaming",
        params: {
          state: "failed",
          manual: true,
          threadId: "thread-active",
          message: "重新生成标题未完成：命名模型不可用",
        },
      });
      receive({
        method: "remote/conversationNaming",
        params: { state: "unknown", manual: true, threadId: "thread-active" },
      });
      assert.deepEqual(notices, [
        { message: "重新生成标题未完成：命名模型不可用", isError: true },
        { message: "重新生成标题未完成，请检查会话命名设置。", isError: true },
      ]);
    },
  );
});

function createHoverAuditMocks(makeNode, button, icon) {
  return {
    core: mockModules(
      [
        "attachments",
        "channels",
        "markdown",
        "notice",
        "scrollFollow",
        "coreActions",
        "fileMentions",
        "compaction",
        "history",
        "streamPacer",
        "transcriptEvents",
        "messageEdit",
        "toolOutput",
        "threadCache",
      ],
      {
        format: { formatDurationMs: () => "5秒" },
        dom: { button, element: makeNode },
        icons: { icon },
        paneRegistry: {
          readMainSessionState: () => ({
            selectedId: "t-hover",
            thread: { id: "t-hover", cwd: "/repo", requests: [] },
            turns: new Map(),
          }),
        },
        coreState: { session: { id: "s1" } },
        turnError: { renderActivityErrorItem: () => makeNode("div") },
        itemPresentation: {
          genericToolPresentation: item => ({ icon: "tools", description: item.tool || "工具", explore: false }),
          reasoningPreviewText: item => item?.summary?.[0] || "Zero P0/P1 issues flagged...",
          reconcileChildren(parent, children) {
            parent.replaceChildren(...children);
          },
          renderTranscriptEvent: () => makeNode("div"),
        },
        media: {
          renderImageViewGroup: () => makeNode("details"),
          renderImageViewItem: () => makeNode("details"),
          setMarkdown(node, text) {
            node.textContent = text;
          },
        },
        subagents: { renderSubagentItem: () => makeNode("div") },
        toolInfo: { commandText: item => item?.command || "git status", renderSkillReadItem: () => makeNode("div") },
        userContent: {
          userDisplayContent: () => ({ text: "", questionReplies: [{ question: "是否继续？", answer: "继续" }] }),
        },
        render: { renderMessageQuotesBar: () => null },
        capabilities: { privateInputScope: () => "local" },
      },
    ),
    editor: mockModules(
      [
        "backgroundTasks",
        "platform",
        "clipboard",
        "notice",
        "coreActions",
        "api",
        "draftRestore",
        "drafts",
        "fileMentions",
        "metrics",
        "modelChoice",
        "promptEditor",
        "scheduledMessage",
        "compaction",
        "eventSync",
        "liveStore",
        "pendingState",
        "receiptRegistry",
        "selectionState",
        "transcript",
        "queue",
        "queueState",
        "connectionState",
        "instances",
        "relatedState",
        "related",
        "threadCache",
        "threadDisplay",
        "shellState",
        "deletionState",
      ],
      {
        dom: { button, element: makeNode },
        icons: { icon },
        scrollFollow: { withTrackedScrollUpdate: (_el, fn) => fn() },
        paneRegistry: {
          getMainConversationPane: () => ({ loadHistory: asyncNoop }),
          readMainComposerState: () => ({ selectedModel: "", selectedEffort: "" }),
          readMainSessionState: () => ({
            selectedId: "t-hover",
            thread: { id: "t-hover", cwd: "/repo", capabilities: { messageEditHistory: false } },
            turns: new Map(),
            historyError: "加载失败",
            historyInitialized: true,
            transcriptChecking: false,
            historyLoading: false,
            historyAutoFailed: false,
          }),
        },
        coreState: { session: { device: { id: "d1" } } },
        stores: { readCache: { remove: asyncNoop }, transcriptCache: { remove: noop } },
        util: { randomId: () => "id1" },
        composerRules: { normalizeSendShortcut: v => v },
        modelCatalog: { reconcileRemoteFastPreference: v => v },
        sendState: { sending: false },
        historyState: { completedItem: () => false, currentClaudeHistoryOrder: () => [] },
        receiptContext: { captureReceiptOwner: v => v },
        streamPacer: { syncStreamText: (_k, text) => ({ text, streaming: false }) },
        transcriptEvents: {
          mergeItemProjection: (p, n) => ({ ...p, ...n }),
          mergeRemoteImageProjection: (_p, _s, i) => i,
        },
        goalState: { antigravityUnsupportedGoalControl: () => "" },
        media: {
          setMarkdown(node, text) {
            node.textContent = text;
          },
        },
        toolInfo: {
          commandText: item => item.command || "echo hi",
          toolResultParts: () => [{ type: "text", text: "x".repeat(21_000) }],
        },
        userContent: { textContent: () => "" },
        sentDisplay: { reconcileConfirmedInputOrder: noop, reconcileSentMessageDisplays: noop },
        model: { splitQuotesByPlacement: () => ({ inline: [], bar: [] }) },
        render: { renderComposerQuotesBar: () => null },
        actionCapabilities: { threadSentMessageEditAllowed: () => true },
        capabilities: { privateInputScope: () => "local" },
        sharedState: { sharedSettingsState: { ready: false, settings: {} } },
      },
    ),
    media: mockModules(
      [
        "channels",
        "clipboard",
        "mediaMenu",
        "notice",
        "coreActions",
        "api",
        "composerRules",
        "fileMentions",
        "skillCatalog",
        "historyState",
        "history",
        "streamPacer",
        "transcript",
        "localFiles",
        "model",
        "shellState",
      ],
      {
        attachments: {
          retryOriginalImage: () => false,
          safeInlineImageSource: v => (typeof v === "string" && v.startsWith("data:image/") ? v : null),
        },
        localInputs: { desktopImagePattern: /^\/api\/desktop\/input-files\/[A-Za-z0-9_-]+$/ },
        markdown: { markdownBlocks: null, stabilizeStreamingMarkdown: t => t, withStableMessageLayout: fn => fn() },
        dom: { $: (sel, root) => root?.querySelector?.(sel) || null, element: makeNode },
        icons: { icon },
        paneRegistry: {
          readMainSessionState: () => ({ followMessages: true, renderedItems: new Map(), turns: new Map() }),
        },
        promptEditor: {
          skillToken(skill) {
            const s = makeNode("span", "inline-skill", skill.displayName || skill.name);
            s.title = skill.displayName || skill.name;
            s.dataset.skillPath = skill.path;
            s.setAttribute("aria-label", `Skill：${skill.displayName || skill.name}`);
            return s;
          },
        },
        transcriptEvents: { mergeRemoteImageProjection: noop },
        render: { locateQuoteTarget: asyncNoop },
        itemPresentation: {
          reconcileChildren(parent, children) {
            parent.replaceChildren(...children);
          },
        },
        mediaState: {
          assetMediaReadVersion: () => 1,
          currentMessageImageOwner: () => true,
          itemMediaReadVersion: () => 1,
          markdownRenderVersion: 1,
          messageImageOwner: () => null,
          messageImageReadSequence: 1,
          remoteImagesMediaVersion: () => 1,
        },
      },
    ),
  };
}

async function verifyPreviewViewportAndClaudeInterruption() {
  const validPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  {
    const dom = createMiniDom();
    await withHarnessMocks(
      createMediaStateMocks16(dom),
      async loader => {
        const { openImagePreview } = await loader.importModule("features/messages/media-state.js");
        const handle = openImagePreview(null, { originalImageSource: validPng, alt: "示例图" });
        const vp = dom.document.querySelector(".image-preview-viewport");
        assert.ok(vp, "主页面图片预览应渲染 .image-preview-viewport");
        assert.equal(vp.hasAttribute("title"), false, "主页面图片预览视口不得设置原生 title");
        assert.ok(vp.getAttribute("aria-label"), "主页面图片预览视口须保留 aria-label");
        handle.close();
      },
      { globals: { document: dom.document, window: dom.window, getComputedStyle: dom.window.getComputedStyle } },
    );
  }
  {
    const dom = createMiniDom();
    let capturedPreviewImage = null;
    const host = dom.makeEl("div");
    host.id = "file-preview";
    dom.document.body.append(host);
    const previewUrl = new URL("http://127.0.0.1:45223/file-preview.html#kind=file&path=a.png&threadId=t-1");
    await withHarnessMocks(
      createWorkspacePreviewMocks16(dom, {
        safeInlineImageSource: s => s,
        onOpenImagePreview: fn => {
          capturedPreviewImage = fn;
        },
      }),
      async loader => {
        await loader.importModule("workspace-preview.js");
        await new Promise(resolve => setImmediate(resolve));
        capturedPreviewImage(null, { originalImageSource: validPng, alt: "示例图" });
        const vp = dom.document.querySelector(".image-preview-viewport");
        assert.ok(vp, "独立预览窗应渲染 .image-preview-viewport");
        assert.equal(vp.hasAttribute("title"), false, "独立预览窗图片视口不得设置原生 title");
        assert.ok(vp.getAttribute("aria-label"), "独立预览窗图片视口须保留 aria-label");
        dom.document.querySelector("#image-preview-dialog")?.close();
      },
      {
        globals: {
          document: dom.document,
          window: dom.window,
          location: previewUrl,
          localStorage: createMemoryStorage(),
          getComputedStyle: dom.window.getComputedStyle,
          CSS: { supports: () => true },
        },
      },
    );
  }
  {
    const dom = createMiniDom();
    const messagesNode = dom.makeEl("div", "messages");
    dom.document.body.append(messagesNode);
    await withHarnessMocks(
      mockModules(["notice"], {
        dom: createDomOverrides(dom.makeEl, dom.document, { button: (t, _l, cb, c) => Object.assign(dom.makeEl("button", c, t), { onclick: cb }) }),
        icons: createIconOverrides(dom.makeEl),
        popup: await realModuleWith("ui/popup.js", { activePopup: null, closePopup: noop }),
        paneRegistry: await realModuleWith("core/pane-registry.js", {
          getMainConversationPane: () => null,
          readMainSessionState: () => ({ selectedId: "claude-1" }),
        }),
        mediaState: { currentMessageImageOwner: () => false, messageImageOwner: () => null },
        shellState: await realModuleWith("features/shell-state.js", { messagesWidthAnchor: null }),
      }),
      async loader => {
        await initConnectedSession(loader, { device: { id: "dev-1" }, capabilities: {} });
        await registerDefaultActions(loader, { renderItem: () => null });
        const historyViewMod = await loader.importModule("features/conversation/history-view.js");
        const { createWindowedTranscriptController } = await loader.importModule("features/conversation/windowed-transcript.js");
        const turn = {
          id: "turn-1",
          status: "interrupted",
          items: [],
          nativeInterruption: { id: "ni-1", source: "claude", text: "Interrupted by user" },
        };
        historyViewMod.renderMessages(true, {
          mode: "main",
          root: messagesNode,
          windowController: createWindowedTranscriptController(),
          threadId: "claude-1",
          backend: "claude",
          creating: false,
          historyInitialized: true,
          thread: { id: "claude-1", backend: "claude", status: { type: "idle" } },
          turns: new Map([["turn-1", turn]]),
          transcriptEvents: new Map(),
          renderedItems: new Map(),
          renderedTurns: new Map(),
          renderedActivities: new Map(),
          followMessages: true,
          sessionPlan: null,
          historyCursor: null,
          historyError: "",
          capabilities: { allowEdit: false, allowFork: false, allowCreating: false },
          getSortedTurns: () => [turn],
          isReadOnly: () => false,
          isActiveThread: () => false,
          compactionLocked: () => false,
          onRendered: noop,
          afterRender: noop,
          updateScrollControl: noop,
          syncEmptyState: noop,
        });
        const note = messagesNode.querySelector(".turn-end");
        assert.ok(note, "Claude 中断轮次应渲染 .turn-end 提示");
        assert.equal(note.title, "Claude 原生中断记录：Interrupted by user", "Claude 原生中断原文悬停提示须保留");
      },
      {
        globals: {
          document: dom.document,
          window: dom.window,
          location: dom.window.location,
          matchMedia: dom.window.matchMedia,
          localStorage: createMemoryStorage(),
          sessionStorage: createMemoryStorage(),
        },
      },
    );
  }
}

test("会话正文清理非必要浏览器默认 hover（title），保留 aria-label 与有信息增量的路径/图标提示", async () => {
  const makeNode = (tag, className = "", text = "") => createAttrTestNode(tag, className, text);
  const button = (text, label, action, className = "") => {
    const n = makeNode("button", className, text);
    n.type = "button";
    n.title = label;
    n.setAttribute("aria-label", label);
    n._clickAction = action;
    return n;
  };
  const fakeDoc = { createElement: tag => makeNode(tag), createTextNode: text => ({ textContent: String(text) }), hidden: false };
  const icon = name => makeNode("span", `ui-icon icon-${name}`);
  const auditMocks = createHoverAuditMocks(makeNode, button, icon);

  // 1-4) 真实加载 activity-state / activity / items / history-state / question-reply
  await withHarnessMocks(
    auditMocks.core,
    async loader => {
      const [activityStateMod, activityMod, itemsMod, historyStateMod, questionReplyMod] = await loadModules(loader, [
        "activityState",
        "activity",
        "items",
        "historyState",
        "questionReply",
      ]);

      const rItem = { id: "r1", type: "reasoning", summary: ["Zero P0/P1 issues flagged in the review"] };
      const actNode = activityMod.renderActivity({ id: "turn-cmd", items: [rItem] }, [rItem], true, false, () => makeNode("details"), false, null);
      const cmdGroup = actNode.querySelector(".activity-body").firstChild;
      assert.equal(cmdGroup.commandGroupState.summary.hasAttribute("title"), false, "过程/思考汇总行不得设置原生 title");
      assert.match(cmdGroup.commandGroupState.summary.getAttribute("aria-label") || "", /Zero P0\/P1/);

      const actSummary = makeNode("summary", "activity-summary");
      activityStateMod.updateActivitySummary({
        turn: { id: "turn-1", durationMs: 5000, items: [] },
        running: false,
        showSummary: true,
        workCount: 2,
        summary: actSummary,
        label: makeNode("span"),
      });
      assert.equal(actSummary.hasAttribute("title"), false, "活动摘要行不得设置重复原生 title");
      assert.match(actSummary.getAttribute("aria-label") || "", /用时 5秒/);

      const planNode = historyStateMod.renderTurnPlan([{ status: "inProgress", step: "排查" }], "turn-1");
      assert.equal(planNode.children[0].hasAttribute("title"), false, "任务清单折叠行不得设置原生 title");
      assert.match(planNode.children[0].getAttribute("aria-label") || "", /展开或收起任务清单/);
      const historyBtn = historyStateMod.historyLoadButton("加载更早消息", noop);
      assert.equal(historyBtn.hasAttribute("title"), false, "带文字历史加载按钮不得设置重复原生 title");
      assert.equal(historyBtn.getAttribute("aria-label"), "加载更早消息");

      const genericTool = itemsMod.renderItem({ id: "g1", type: "dynamicToolCall", tool: "read_file", status: "completed" }, null, true, false);
      assert.equal(genericTool.genericToolView.summary.hasAttribute("title"), false, "通用工具行不得设置原生 title");
      assert.equal(genericTool.genericToolView.summary.getAttribute("aria-label"), "read_file");
      const reasoningItem = itemsMod.renderItem({ id: "r2", type: "reasoning", status: "completed" }, null, true, false);
      assert.equal(reasoningItem.firstChild.hasAttribute("title"), false, "思考条目行不得设置原生 title");
      const commandItem = itemsMod.renderItem({ id: "c1", type: "commandExecution", command: "git status", status: "completed" }, null, true, false);
      assert.equal(commandItem.firstChild.hasAttribute("title"), false, "命令条目行不得设置原生 title");
      const userQ = itemsMod.renderItem({ id: "u1", type: "userMessage" }, null, false, false);
      assert.equal(userQ.querySelector(".user-reply-question").hasAttribute("title"), false, "用户问答问题标题不得设置重复原生 title");
      const claudeQ = questionReplyMod.renderClaudeQuestionReply([{ header: "确认", question: "是否继续？", answer: "是", images: [] }], null, "claude");
      assert.equal(claudeQ.querySelector(".user-reply-question").hasAttribute("title"), false, "问答回复问题标题不得设置重复原生 title");
    },
    { globals: { document: fakeDoc, HTMLDetailsElement: function HTMLDetailsElement() {} } },
  );

  // 5-6) 折叠区“显示更多输出”、行内消息编辑器“取消/发送”、历史错误“重试”及已编辑文件卡片
  await withHarnessMocks(
    auditMocks.editor,
    async loader => {
      const [toolOutputMod, messageEditMod, editedFilesMod, historyMod] = await loadModules(loader, ["toolOutput", "messageEdit", "editedFiles", "history"]);
      const longText = "a".repeat(21_000);
      for (const [kind, item] of [
        ["genericTool", { id: "t1", type: "dynamicToolCall", tool: "read", status: "completed" }],
        ["reasoning", { id: "t2", type: "reasoning", content: [longText] }],
        ["commandExecution", { id: "t3", type: "commandExecution", command: "cat big.log", output: longText }],
        ["fileChange", { id: "t4", type: "fileChange", changes: [{ path: "a.js", diff: longText }] }],
      ]) {
        const details = makeNode("details");
        details.open = true;
        toolOutputMod.renderToolOutput(details, item);
        const body = details.querySelector(".tool-body");
        const moreBtn = body.children.find(n => n.tagName === "BUTTON" && n.textContent === "显示更多输出");
        assert.ok(moreBtn, `${kind} 超长输出应渲染“显示更多输出”按钮`);
        assert.equal(moreBtn.hasAttribute("title"), false, `${kind} “显示更多输出”按钮不得设置原生 title`);
        assert.equal(moreBtn.getAttribute("aria-label"), "显示更多输出");
        if (kind === "commandExecution") {
          assert.equal(body.querySelector(".command-shell-copy").title, "复制完整命令输出", "命令纯图标复制按钮须保留 title");
        }
      }
      messageEditMod.setEditingMessage({ threadId: "t-hover", turnId: "turn1", messageId: "m1", text: "旧内容", form: null });
      const editorForm = messageEditMod.messageEditor();
      const cancelBtn = editorForm.querySelector(".message-editor-cancel");
      const sendBtn = editorForm.querySelector(".message-editor-send");
      assert.equal(cancelBtn.hasAttribute("title"), false, "行内编辑器“取消”按钮不得设置原生 title");
      assert.equal(cancelBtn.getAttribute("aria-label"), "取消编辑消息");
      assert.equal(sendBtn.hasAttribute("title"), false, "行内编辑器“发送”按钮不得设置原生 title");
      const historyRetryBtn = historyMod.historyPlaceholder().children.find(n => n.tagName === "BUTTON");
      assert.equal(historyRetryBtn.hasAttribute("title"), false, "历史错误区带文字“重试”按钮不得设置原生 title");
      assert.equal(historyRetryBtn.getAttribute("aria-label"), "重试加载最新消息");

      const retryBtn = renderTurnErrorNotice(
        { code: "rate_limit", message: "请求过于频繁", retryable: true },
        { canRetry: true, retrying: false, onRetry: noop },
      ).querySelector(".turn-error-retry-inline");
      assert.equal(retryBtn.hasAttribute("title"), false, "终态报错带文字“重试”按钮不得设置原生 title");
      assert.equal(retryBtn.getAttribute("aria-label"), "重试");

      const editedCard = editedFilesMod.renderEditedFiles(
        {
          items: [
            {
              type: "fileChange",
              changes: ["a", "b", "c", "d"].map(n => ({ path: `/repo/src/${n}.js`, kind: "update", diff: "+1" })),
            },
          ],
        },
        null,
      );
      assert.equal(editedCard.querySelector(".edited-files-summary").title, "src/a.js", "已编辑文件行须继续保留路径悬停提示");
      const editedMore = editedCard.querySelector(".edited-files-more");
      assert.equal(editedMore.hasAttribute("title"), false, "已编辑文件“再显示 N 个文件”按钮不得设置原生 title");
      assert.equal(editedMore.getAttribute("aria-label"), "再显示 1 个文件");
      editedMore._clickAction?.();
      assert.equal(editedMore.hasAttribute("title"), false, "切换展开态后按钮仍不得设置原生 title");
    },
    { globals: { document: fakeDoc, requestAnimationFrame: fn => (fn(), 1) } },
  );

  // 7) 视频卡片与正文文件附件胶囊
  const attachments = await import("../../assets/harness/attachments.js");
  const videoId = "a".repeat(64);
  const videoHtml = attachments.videoPreviewMarkup({ url: `/api/videos/${videoId}`, poster: `/api/videos/${videoId}/poster`, name: "demo.mp4" });
  assert.doesNotMatch(videoHtml, /\stitle="/, "视频卡片按钮不得设置重复原生 title");
  assert.doesNotMatch(videoHtml, /\saria-label="/, "视频卡片内联 HTML 不依赖会被 DOMPurify(ALLOW_ARIA_ATTR:false) 剥离的 aria-label");
  const boundVideoBtn = makeNode("button", "message-video-preview");
  boundVideoBtn.title = "legacy-title";
  const posterEl = makeNode("img", "message-video-poster");
  posterEl.setAttribute("data-remote-media", `/api/videos/${videoId}/poster`);
  boundVideoBtn.append(posterEl, makeNode("span", "message-video-name", "demo.mp4"));
  const origLocation = globalThis.location;
  const origDocument = globalThis.document;
  globalThis.location = { origin: "http://127.0.0.1:45223", href: "http://127.0.0.1:45223/" };
  try {
    attachments.bindMessageVideos({ querySelectorAll: () => [boundVideoBtn] });
  } finally {
    if (origLocation === undefined) delete globalThis.location;
    else globalThis.location = origLocation;
  }
  assert.equal(boundVideoBtn.hasAttribute("title"), false, "bindMessageVideos 应确保无原生 title");
  assert.equal(boundVideoBtn.getAttribute("aria-label"), "预览视频：demo.mp4");
  assert.equal(boundVideoBtn.getAttribute("aria-haspopup"), "dialog");
  const sheet = loadHarnessCss();
  for (const [sel, prop, val, opts, msg] of [
    [".message-video-preview", "--video-preview-max", "150px", { media: null }, "正文视频卡片桌面端应按原比例收缩且封面宽高上限对齐正文图片 150px"],
    [".message-video-preview", "display", "inline-flex", { media: null }],
    [".message-video-preview", "flex-direction", "column", { media: null }],
    [".message-video-preview", "width", "fit-content", { media: null }],
    [".message-video-preview", "max-width", /^min\(100%,\s*var\(--video-preview-max\)\)$/, { media: null }],
    [".message-video-poster", "display", "block", undefined, "正文视频封面图应保留原比例（含 9:16 竖屏）并在最大宽高盒内等比缩放"],
    [".message-video-poster", "width", "auto"],
    [".message-video-poster", "height", "auto"],
    [".message-video-poster", "max-width", /^min\(100%,\s*var\(--video-preview-max\)\)$/],
    [".message-video-poster", "max-height", "var(--video-preview-max)"],
    [".message-video-poster", "object-fit", "contain"],
    [".message-video-name", "display", "block", undefined, "正文视频文件名栏应严格跟随封面宽度省略，不得撑宽竖屏卡片"],
    [".message-video-name", "width", "0"],
    [".message-video-name", "min-width", "100%"],
    [".message-video-preview", "--video-preview-max", "120px", { media: "max-width: 760px" }, "手机端正文视频卡片封面宽高上限应与正文图片一致收紧至 120px"],
  ]) {
    assert.equal(sheet.hasDeclaration(sel, prop, val, opts), true, msg);
  }
  globalThis.document = fakeDoc;
  try {
    const fileChip = attachments.renderMessageFileAttachment({ type: "mention", kind: "file", name: "README.md" });
    assert.equal(fileChip.hasAttribute("title"), false, "正文文件附件胶囊不得设置重复原生 title");
    assert.equal(fileChip.getAttribute("aria-label"), "文件：README.md");
    const folderChip = attachments.renderMessageFileAttachment({ type: "mention", kind: "folder", name: "docs" });
    assert.equal(folderChip.hasAttribute("title"), false, "正文文件夹附件胶囊不得设置重复原生 title");
    assert.equal(folderChip.getAttribute("aria-label"), "文件夹：docs");
  } finally {
    globalThis.document = origDocument;
  }

  // 8) 正文图片链接、正文 Skill 胶囊、已查看图像卡片与预览视口边界
  await withHarnessMocks(
    auditMocks.media,
    async loader => {
      const mediaMod = await loader.importModule("features/messages/media.js");
      const remoteImgLink = mediaMod.messageImage({ url: "/api/images/12345678901234567890" }, "架构图", undefined, null);
      assert.equal(remoteImgLink.hasAttribute("title"), false, "远程图片链接不得设置原生 title");
      assert.equal(remoteImgLink.getAttribute("aria-label"), "预览图片：架构图");
      const desktopImgLink = mediaMod.messageImage(null, "本地截图", "/api/desktop/input-files/abc123", null);
      assert.equal(desktopImgLink.hasAttribute("title"), false, "本机暂存图片链接不得设置原生 title");
      assert.equal(desktopImgLink.getAttribute("aria-label"), "预览图片：本地截图");
      let replacedSkill = null;
      const skillRef = makeNode("span", "message-skill-reference", "my-skill");
      skillRef.title = "/home/user/.skills/my-skill";
      skillRef.replaceWith = next => {
        replacedSkill = next;
      };
      mediaMod.setMarkdown(
        { innerHTML: "", querySelector: () => null, querySelectorAll: sel => (sel === ".message-skill-reference" ? [skillRef] : []) },
        "my-skill",
        [],
      );
      assert.equal(replacedSkill.dataset.skillPath, "/home/user/.skills/my-skill", "正文 Skill 须先读取原 reference.title 路径");
      assert.equal(replacedSkill.hasAttribute("title"), false, "正文 .message-skill 胶囊不得保留原生 title");
      assert.equal(replacedSkill.getAttribute("aria-label"), "Skill：my-skill");
      const imgViewNode = mediaMod.renderImageViewGroup([{ id: "iv1", path: "docs/arch.png", status: "completed" }], null);
      assert.equal(imgViewNode.querySelector(".image-view-entry").title, "docs/arch.png", "已查看图像卡片行须继续保留路径悬停提示");
    },
    { globals: { document: fakeDoc } },
  );
  await verifyPreviewViewportAndClaudeInterruption();

  // 9) 正文文件引用链接、压缩 ⓘ 按钮与消息底栏纯图标按钮/时间戳仍按规范保留 title
  const mdRenderer = await createTestMarkdown();
  assert.match(
    mdRenderer.markdown("参见 [渲染器](assets/harness/markdown-renderer.js)"),
    /title="assets\/harness\/markdown-renderer\.js"/,
    "正文文件引用链接须继续保留原路径悬停提示",
  );
  const actionRoot = makeNode("article", "message agent-message");
  actionRoot.ownerDocument = fakeDoc;
  renderMessageActions(
    actionRoot,
    { id: "m1", type: "agentMessage", text: "ok", status: "completed", messageMetadata: { sentAtMs: 1700000000000 } },
    { threadId: "t-hover", inActivity: false, completed: true },
    { icon, copy: noop },
  );
  assert.equal(actionRoot.querySelector(".message-action-button")?.title, "复制回复", "消息底部纯图标操作按钮须继续保留 title");
  assert.ok(actionRoot.querySelector(".message-time")?.title, "消息相对时间戳须继续保留完整时间 title");
});

test("消息操作栏图标间与图标到日期可见净距视觉对齐、断点一致且跨日重绘与异常时间戳守卫有效", async () => {
  const sheet = loadHarnessCss();
  assert.equal(sheet.hasDeclaration(".message-action-space", "min-height", "var(--control-inline-size)", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-actions", "--message-action-button-width", "26px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-actions", "gap", "0", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-actions", "min-height", "var(--control-inline-size)", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-action-button", "width", "var(--message-action-button-width)", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-action-button", "height", "var(--control-inline-size)", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-action-button .ui-icon", "width", "16px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-action-button .ui-icon", "height", "16px", { media: null }), true);
  const gapCalcRe = /^calc\(\(var\(--message-action-button-width\) - 16px\)\s*\/\s*2 \+ 2px\)$/;
  assert.equal(sheet.hasDeclaration(".message-action-button + .message-time", "margin-left", gapCalcRe, { media: null }), true);
  assert.equal(
    sheet.hasDeclaration(".user-message-action > .message-time:not(:last-child)", "margin-right", gapCalcRe, {
      media: null,
    }),
    true,
  );
  const coarseOrNarrow = { media: "(hover: none), (pointer: coarse), (max-width: 760px)" };
  assert.equal(sheet.hasDeclaration(".message-more-button", "opacity", "1", coarseOrNarrow), true);
  assert.equal(sheet.hasDeclaration(".message-actions", "--message-action-button-width", "28px", coarseOrNarrow), true);
  assert.equal(sheet.hasDeclaration(".user-message-action", "opacity", "1", coarseOrNarrow), true);
  assert.equal(sheet.hasDeclaration(".agent-message > .message-action-space .message-time", "opacity", "1", coarseOrNarrow), true);

  // DOM 行为与边界：验证助手/用户子节点顺序、仅时间态、超大异常时间戳不渲染空壳、以及跨 0 点/7 天重绘刷新
  const dom = createMiniDom();
  const createStubNode = (tag, className = "") => {
    const node = dom.makeEl(tag, className);
    Object.defineProperty(node, "isConnected", { get: () => !!node.parentNode, configurable: true });
    return node;
  };
  const ownerDocument = { createElement: tag => createStubNode(tag) };
  const callbacks = { icon: name => createStubNode("span", `ui-icon icon-${name}`), copy() {}, edit() {}, fork() {} };
  const sentAtMs = new Date(2026, 2, 5, 23, 55, 0).getTime();

  // 1) 助手消息完整顺序：[copy, more, time]，且跨 0 点与跨 7 天重绘自动更新文本
  const agentRoot = createStubNode("article", "message agent-message");
  agentRoot.ownerDocument = ownerDocument;
  const agentItem = { id: "a1", type: "agentMessage", status: "completed", messageMetadata: { sentAtMs } };
  renderMessageActions(
    agentRoot,
    agentItem,
    {
      threadId: "t1",
      completed: true,
      forkSupported: true,
      turnId: "turn-1",
      nowMs: new Date(2026, 2, 5, 23, 59, 0).getTime(),
    },
    callbacks,
  );
  const agentPanel = agentRoot.querySelector(".message-actions");
  assert.deepEqual(
    agentPanel.children.map(c => c.tagName),
    ["BUTTON", "BUTTON", "TIME"],
  );
  assert.equal(agentPanel.children[2].textContent, "23:55");
  renderMessageActions(
    agentRoot,
    agentItem,
    {
      threadId: "t1",
      completed: true,
      forkSupported: true,
      turnId: "turn-1",
      nowMs: new Date(2026, 2, 6, 0, 1, 0).getTime(),
    },
    callbacks,
  );
  assert.equal(agentRoot.querySelector(".message-time").textContent, "星期四23:55");
  renderMessageActions(
    agentRoot,
    agentItem,
    {
      threadId: "t1",
      completed: true,
      forkSupported: true,
      turnId: "turn-1",
      nowMs: new Date(2026, 2, 12, 0, 1, 0).getTime(),
    },
    callbacks,
  );
  assert.equal(agentRoot.querySelector(".message-time").textContent, "3月5日 23:55");

  // 2) 用户消息完整顺序：[time, copy, edit] 与不可编辑态 [time, copy]
  const userRoot = createStubNode("article", "message user-message");
  userRoot.ownerDocument = ownerDocument;
  userRoot.append(createStubNode("div", "user-bubble"));
  const userItem = { id: "u1", type: "userMessage", messageMetadata: { sentAtMs, editable: true } };
  renderMessageActions(userRoot, userItem, { threadId: "t1", isLastUserMessage: true, editSupported: true, nowMs: sentAtMs }, callbacks);
  assert.deepEqual(
    userRoot.querySelector(".message-actions").children.map(c => c.tagName),
    ["TIME", "BUTTON", "BUTTON"],
  );
  renderMessageActions(userRoot, userItem, { threadId: "t1", isLastUserMessage: false, editSupported: true, nowMs: sentAtMs }, callbacks);
  assert.deepEqual(
    userRoot.querySelector(".message-actions").children.map(c => c.tagName),
    ["TIME", "BUTTON"],
  );

  // 3) 仅时间无按钮时只渲染 [time]；超大异常时间戳（> MAX_TIMESTAMP_MS）且无按钮时不渲染空壳占位
  const timeOnlyRoot = createStubNode("article", "message agent-message");
  timeOnlyRoot.ownerDocument = ownerDocument;
  renderMessageActions(
    timeOnlyRoot,
    { id: "a2", type: "agentMessage", status: "inProgress", messageMetadata: { sentAtMs } },
    { threadId: "t1", completed: false, nowMs: sentAtMs },
    callbacks,
  );
  assert.deepEqual(
    timeOnlyRoot.querySelector(".message-actions").children.map(c => c.tagName),
    ["TIME"],
  );

  const invalidTimeRoot = createStubNode("article", "message agent-message");
  invalidTimeRoot.ownerDocument = ownerDocument;
  renderMessageActions(
    invalidTimeRoot,
    { id: "a3", type: "agentMessage", status: "inProgress", messageMetadata: { sentAtMs: 1e16 } },
    { threadId: "t1", completed: false },
    callbacks,
  );
  assert.equal(invalidTimeRoot.querySelector(".message-action-space"), null);
});

function createActivityClock(isReducedMotion) {
  let now = 1000;
  let nextTimerId = 1;
  const timers = new Map();
  const RealDate = globalThis.Date;
  class FakeDate extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return now;
    }
  }

  const scheduleTimer = (fn, delay = 0) => {
    const id = nextTimerId++;
    timers.set(id, { id, due: now + Math.max(0, delay), fn });
    return id;
  };
  const cancelTimer = id => {
    timers.delete(id);
  };
  // 按到期时间依次执行，回调新注册的任务也要参与本次时间推进。
  const advanceBy = ms => {
    const target = now + ms;
    while (true) {
      let next = null;
      for (const timer of timers.values()) {
        if (timer.due <= target && (!next || timer.due < next.due)) next = timer;
      }
      if (!next) break;
      timers.delete(next.id);
      now = next.due;
      next.fn();
    }
    now = target;
  };
  const fakeDoc = { hidden: false };
  return {
    advanceBy,
    globals: {
      Date: FakeDate,
      performance: { now: () => now },
      setTimeout: scheduleTimer,
      clearTimeout: cancelTimer,
      setInterval: () => 1,
      clearInterval: noop,
      matchMedia: query => ({ matches: query.includes("prefers-reduced-motion") ? isReducedMotion() : false }),
      document: fakeDoc,
      HTMLDetailsElement: function HTMLDetailsElement() {},
    },
  };
}

function createActivityView(scroll = {}) {
  const makeNode = (tag, className = "", text = null) =>
    createAttrTestNode(tag, className, text, {
      style: {},
      open: false,
      ...scroll,
      get childElementCount() {
        return this.children.length;
      },
      getBoundingClientRect() {
        return { width: Math.max(60, this._text.length * 10), height: 20 };
      },
    });
  const mocks = {
    format: { formatDurationMs: () => "1秒" },
    dom: { element: (tag, className = "", text = null) => makeNode(tag, className, text) },
    icons: {
      icon: name => {
        const el = makeNode("span", `ui-icon icon-${name}`);
        el.dataset.icon = name;
        return el;
      },
    },
    itemPresentation: {
      genericToolPresentation: item => ({
        icon: item.icon || "eye",
        description: item.desc || item.tool,
        explore: !!item.explore,
      }),
      reasoningPreviewText: item => item?.summary?.[0] || "",
      reconcileChildren(parent, children) {
        parent.replaceChildren(...children);
      },
    },
  };
  const renderDetail = item => makeNode("details", "tool-item", item.desc || item.command || item.id);
  return { makeNode, mocks, renderDetail };
}

function activityRenderer(activityMod, renderDetail) {
  return (turnId, list, running) => {
    const act = activityMod.renderActivity({ id: turnId, items: list }, list, running, false, renderDetail, false, null);
    return act.querySelector(".activity-body").firstChild;
  };
}

const tool = (id, desc, status = "running", icon = "eye") => ({
  id,
  type: "dynamicToolCall",
  source: "antigravity",
  tool: "read_file",
  desc,
  icon,
  explore: true,
  status,
});

test("折叠过程行方案 A：420ms 停留尾帧合并、320ms 空窗防抖、同项思考直通、终态零延迟与柔和淡换", async () => {
  const sheet = loadHarnessCss();
  const dom = createMiniDom();
  await withHarnessMocks(
    mockModules([], { dom: { element: dom.makeEl } }),
    async loader => {
      const { icon } = await loader.importModule("ui/icons.js");
      const thinkingGlyph = icon("thinking");
      assert.match(thinkingGlyph.innerHTML, /<circle class="thinking-bulb-core"[^>]*><path /, "thinking 图标必须包含 thinking-bulb-core 圆芯与外廓 path");
    },
    { globals: { document: dom.document } },
  );

  // 1) CSS 门禁：方案 A 淡入淡出、运行中思考态保留柔化图标槽、减少动态效果关闭过渡、通用 tools 图标隐藏左下角未读圆点
  assert.equal(sheet.hasDeclaration(".command-group-title-stage", "position", "relative", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".command-group-title-stage", "display", "grid", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".command-group-title-stage", "align-items", "center", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".command-group-title-stage", "min-width", "0", { media: null }), true);
  assert.equal(
    sheet.hasDeclaration(
      ".command-group-title.working-label.is-entering",
      "animation",
      /^working-shimmer 2\.5s linear infinite,\s*command-group-fade-in 180ms ease-out both$/,
      { media: null },
    ),
    true,
  );
  assert.equal(sheet.hasDeclaration(".command-group-title.is-exiting", "animation", "command-group-fade-out 140ms ease-out forwards", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".command-group.running.thinking-group > .command-group-summary", "display", "grid"), true);
  assert.equal(sheet.hasDeclaration(".command-group.running.thinking-group > .command-group-summary", "width", "fit-content"), true);
  const fadeInKf = sheet.getKeyframes("command-group-fade-in")[0];
  assert.ok(fadeInKf, "必须定义 @keyframes command-group-fade-in");
  const fadeInFrom = fadeInKf.steps.find(step => step.keys.includes("from") || step.keys.includes("0%"));
  const fadeInTo = fadeInKf.steps.find(step => step.keys.includes("to") || step.keys.includes("100%"));
  assert.ok(fadeInFrom?.declarations.some(d => d.prop === "opacity" && d.value === "0"));
  assert.ok(fadeInTo?.declarations.some(d => d.prop === "opacity" && d.value === "1"));
  assert.equal(sheet.hasDeclaration(".ui-icon .session-tools-unread-dot", "display", "none"), true);
  const reducedMotionMedia = { media: "prefers-reduced-motion: reduce" };
  assert.equal(sheet.hasDeclaration(".command-group-title.is-entering", "animation", "none", reducedMotionMedia), true);
  assert.equal(sheet.hasDeclaration(".command-group-title.is-exiting", "animation", "none", reducedMotionMedia), true);

  // 2) 运行时虚拟时钟测试：原生 ESM 真实加载 activity-state.js + activity.js，验证渐缓状态机全部边界
  let reducedMotion = false;
  const { advanceBy, globals } = createActivityClock(() => reducedMotion);
  const fakeDoc = globals.document;
  const { makeNode, mocks, renderDetail } = createActivityView();
  await withHarnessMocks(
    mockModules(["markdown", "scrollFollow", "coreActions", "compaction", "history", "streamPacer", "toolInfo", "toolOutput", "userContent", "threadCache"], {
      ...mocks,
      paneRegistry: {
        readMainSessionState: () => ({
          thread: { id: "t-pace", cwd: "/repo", requests: [], status: { activeFlags: [] } },
        }),
      },
      coreState: { session: { id: "s-pace" } },
      media: {
        renderImageViewGroup: () => makeNode("details"),
        setMarkdown(node, text) {
          node.textContent = text;
        },
      },
    }),
    async loader => {
      const [activityStateMod, activityMod] = await loadModules(loader, ["activityState", "activity"]);
      const renderGroup = activityRenderer(activityMod, renderDetail);

      // 2a) 首帧零延迟显示，且展开明细始终实时
      const items = [tool("t1", "读取文件 · a.js", "running", "eye")];
      const group = renderGroup("turn-main", items, true);
      group.open = true;
      renderGroup("turn-main", items, true);
      assert.equal(group.commandGroupState.title.textContent, "读取文件 · a.js", "首帧须零延迟显示");
      assert.equal(group.commandGroupState.icon, "eye");
      assert.equal(group.commandGroupState.panel.children.length, 1);

      // 2b) 90ms 后 t1 完成进入空窗，不得立即闪回“正在思考”
      advanceBy(90);
      items[0].status = "completed";
      renderGroup("turn-main", items, true);
      assert.equal(group.commandGroupState.title.textContent, "读取文件 · a.js", "空窗 320ms 内不得闪切回正在思考");

      // 2c) 50ms 后连续快工具 t2、t3 到达（仍在 420ms 停留期内）：标题不闪烁，明细面板实时增长，停留期满直接合并到最新 t3
      advanceBy(50);
      items.push(tool("t2", "读取文件 · b.js", "running", "eye"));
      renderGroup("turn-main", items, true);
      assert.equal(group.commandGroupState.title.textContent, "读取文件 · a.js", "420ms 停留期内不提前切到 t2");
      assert.equal(group.commandGroupState.panel.children.length, 2, "展开明细须实时更新，不受摘要渐缓影响");

      advanceBy(100);
      items[1].status = "completed";
      items.push({ id: "c1", type: "commandExecution", command: "cargo test", status: "running" });
      renderGroup("turn-main", items, true);
      assert.equal(group.commandGroupState.title.textContent, "读取文件 · a.js", "停留期内应仅暂存尾帧 c1");
      assert.equal(group.commandGroupState.panel.children.length, 3);

      // 到达首帧后 420ms（已推进 240ms，再推进 180ms）→ 一次性平滑切到最新命令 c1，且图标语义为 terminal（不回退 tools）
      advanceBy(180);
      assert.equal(group.commandGroupState.title.textContent, "正在运行命令", "停留期满应跳过过期中间态 t2 直接合并到最新 c1");
      assert.equal(group.commandGroupState.icon, "terminal", "运行命令态图标须为 terminal 而非回退 tools");
      assert.equal(group.commandGroupState.title.classList.contains("is-entering"), true, "跨步骤切换须触发柔和淡入");
      assert.equal(
        group.commandGroupState.titleStage.children.some(c => c.classList.contains("is-exiting")),
        true,
        "切换瞬间应存在锁定宽度的退场层",
      );
      advanceBy(200);
      assert.equal(
        group.commandGroupState.titleStage.children.some(c => c.classList.contains("is-exiting")),
        false,
        "200ms 后退场层须清理干净",
      );
      assert.equal(group.commandGroupState.title.classList.contains("is-entering"), false);

      // 2d) 停留足够后 c1 完成进入长空窗：未满 320ms 不切，满 320ms 后才平滑显现“正在思考”并切为 thinking 图标
      advanceBy(300);
      items[2].status = "completed";
      renderGroup("turn-main", items, true);
      assert.equal(group.commandGroupState.title.textContent, "正在运行命令", "刚进入空窗不得立刻显示正在思考");
      advanceBy(280);
      assert.equal(group.commandGroupState.title.textContent, "正在运行命令", "未满 320ms 空窗宽限仍保持原状态");
      advanceBy(40);
      assert.equal(group.commandGroupState.title.textContent, "正在思考", "空窗超过 320ms 后应平滑显现正在思考");
      assert.equal(group.commandGroupState.icon, "thinking", "运行中思考态须使用 thinking 图标保持左对齐");

      // 2e) 同条 reasoning 项流式追加：原地直通不重置标题节点、不触发退场动画
      advanceBy(450);
      items.push({ id: "r1", type: "reasoning", summary: ["正在排查"], status: "running" });
      renderGroup("turn-main", items, true);
      assert.equal(group.commandGroupState.title.textContent, "正在排查");
      advanceBy(210);
      const reasoningTitleNode = group.commandGroupState.title;
      items[3].summary = ["正在排查折叠过程行渐缓逻辑"];
      renderGroup("turn-main", items, true);
      assert.equal(group.commandGroupState.title, reasoningTitleNode, "同条思考流式追加须原地复用节点以保护流光相位");
      assert.equal(group.commandGroupState.title.textContent, "正在排查折叠过程行渐缓逻辑");
      assert.equal(
        group.commandGroupState.titleStage.children.some(c => c.classList.contains("is-exiting")),
        false,
      );

      // 2f) 分组结束（running=false）：哪怕刚提交新状态仍在停留期，也必须 0ms 立即收敛为整组汇总并清空挂起定时器
      items.push(tool("t4", "读取文件 · c.js", "running", "eye"));
      renderGroup("turn-main", items, true);
      items[4].status = "completed";
      renderGroup("turn-main", items, false);
      assert.equal(group.commandGroupState.title.textContent, "浏览了文件运行了命令", "分组结束须 0ms 立即收敛为整组汇总");
      assert.equal(group.commandGroupState.pendingTimer, null, "收敛后不得残留挂起渐缓定时器");

      // 2g) 切后台 stopActivityTimer 冲刷挂起尾帧并清零定时器；syncActivityTimer 仅停读秒不误取消过渡；prefers-reduced-motion 直出
      const bgItems = [tool("b1", "读取文件 · x.js", "running")];
      const bgGroup = renderGroup("turn-bg", bgItems, true);
      advanceBy(50);
      renderGroup("turn-bg", [tool("b1", "读取文件 · x.js", "completed"), tool("b2", "读取文件 · y.js", "running")], true);
      assert.equal(bgGroup.commandGroupState.title.textContent, "读取文件 · x.js");
      assert.ok(bgGroup.commandGroupState.pendingTimer != null);
      activityStateMod.syncActivityTimer();
      assert.ok(bgGroup.commandGroupState.pendingTimer != null, "syncActivityTimer 仅停耗时读秒时不得误取消活动组渐缓过渡");
      fakeDoc.hidden = true;
      activityStateMod.stopActivityTimer();
      assert.equal(bgGroup.commandGroupState.title.textContent, "读取文件 · y.js", "切后台须立即冲刷挂起尾帧");
      assert.equal(bgGroup.commandGroupState.pendingTimer, null, "切后台不得保留后台定时器");
      fakeDoc.hidden = false;

      reducedMotion = true;
      const rmGroup = renderGroup("turn-rm", [tool("m1", "读取文件 · m1.js", "running")], true);
      advanceBy(40);
      renderGroup("turn-rm", [tool("m1", "读取文件 · m1.js", "completed"), tool("m2", "读取文件 · m2.js", "running")], true);
      assert.equal(rmGroup.commandGroupState.title.textContent, "读取文件 · m2.js", "减少动态效果下应直出最新文案");
      assert.equal(
        rmGroup.commandGroupState.titleStage.children.some(c => c.classList.contains("is-exiting")),
        false,
        "减少动态效果下不得产生过渡退场层",
      );
    },
    { globals },
  );
});

test("折叠过程行方案 A 首轮深审回归：空窗防饿死、同态回退、未展开锁收敛、迁移保护与 reduced-motion 特指度", async () => {
  const sheet = loadHarnessCss();

  // 1) CSS 特指度门禁：reduced-motion 必须覆盖 .command-group-title.working-label.is-entering (0,3,0)
  assert.equal(
    sheet.hasDeclaration(".command-group-title.working-label.is-entering", "animation", "none", {
      media: "prefers-reduced-motion: reduce",
    }),
    true,
    "reduced-motion 须包含 .command-group-title.working-label.is-entering 以避免 (0,3,0) 特指度失效",
  );

  // 2) 运行时回归环境（原生 ESM 真实加载 activity-state.js + activity.js + history-view.js）
  let reducedMotion = false;
  let locked = false;
  const { advanceBy, globals } = createActivityClock(() => reducedMotion);
  const { makeNode, mocks, renderDetail } = createActivityView({ clientHeight: 200, scrollHeight: 200, scrollTop: 0 });
  const threadObj = { id: "t-reg", cwd: "/repo", requests: [], status: { activeFlags: [] } };
  await withHarnessMocks(
    mockModules(
      [
        "messageActions",
        "backgroundTasks",
        "clipboard",
        "notice",
        "scrollFollow",
        "stateBlock",
        "approvalState",
        "optionsState",
        "promptEditor",
        "skillCatalog",
        "sendTiming",
        "fork",
        "history",
        "liveStore",
        "pendingState",
        "editedFiles",
        "mediaState",
        "messageEdit",
        "questionReply",
        "subagents",
        "toolInfo",
        "toolOutput",
        "queueState",
        "actionCapabilities",
        "capabilities",
        "relatedState",
        "related",
        "threadCache",
        "shellState",
      ],
      {
        ...mocks,
        markdown: { settleScrollAfterContentChange: () => false },
        coreActions: { renderItem: renderDetail },
        paneRegistry: { readMainSessionState: () => ({ selectedId: "t-reg", thread: threadObj }) },
        coreState: { session: { id: "s-reg", device: { id: "d-reg" } } },
        stores: { readCache: { get: async () => null }, transcriptCache: { get: () => null } },
        compaction: { compactionLocked: () => locked },
        historyState: { historyLoadButton: () => makeNode("button"), renderTurnPlan: () => makeNode("div") },
        selectionState: { welcomeNode: () => makeNode("div") },
        streamPacer: {
          feedStreamText: () => false,
          streamPacerRenderState: () => ({ displayedLength: 0, active: false }),
        },
        transcriptEvents: { compactionAfterTurn: () => [] },
        turnError: { renderTurnErrorNotice: () => makeNode("div") },
        media: {
          renderImageViewGroup: () => makeNode("details"),
          setMarkdown(node, text) {
            const codeMatch = String(text).match(/^`([^`]+)`$/);
            if (codeMatch) {
              const code = makeNode("code", "", codeMatch[1]);
              node._text = codeMatch[1];
              node.replaceChildren(code);
            } else {
              node.textContent = text;
            }
          },
        },
        userContent: { loadMessageSkillChoices: asyncNoop },
      },
    ),
    async loader => {
      const [activityMod, historyViewMod] = await loadModules(loader, ["activity", "historyView"]);
      const renderGroup = activityRenderer(activityMod, renderDetail);

      // 2a) idle-gap-thinking 挂起期间高频重复渲染不得推迟 320ms 定时器（防饿死）
      const gapItems = [tool("g1", "读取文件 · gap.js", "running", "eye")];
      const gapGroup = renderGroup("turn-gap", gapItems, true);
      advanceBy(500);
      gapItems[0].status = "completed";
      renderGroup("turn-gap", gapItems, true);
      assert.equal(gapGroup.commandGroupState.title.textContent, "读取文件 · gap.js");
      for (const stepMs of [100, 100, 80]) {
        advanceBy(stepMs);
        renderGroup("turn-gap", gapItems, true);
        assert.equal(gapGroup.commandGroupState.title.textContent, "读取文件 · gap.js", "320ms 宽限期满前不得提前切到正在思考");
      }
      advanceBy(40);
      assert.equal(gapGroup.commandGroupState.title.textContent, "正在思考", "重复重渲染下仍须在首次进入空窗满 320ms 时准时触发正在思考");

      // 2b) step -> idle-gap -> 同视觉 step 回退时清除空窗定时器
      advanceBy(500);
      const cmdItems = [{ id: "c1", type: "commandExecution", command: "ls", status: "running" }];
      const sameGroup = renderGroup("turn-same", cmdItems, true);
      advanceBy(500);
      cmdItems[0].status = "completed";
      renderGroup("turn-same", cmdItems, true);
      assert.ok(sameGroup.commandGroupState.pendingTimer != null);
      advanceBy(100);
      cmdItems.push({ id: "c2", type: "commandExecution", command: "pwd", status: "running" });
      renderGroup("turn-same", cmdItems, true);
      assert.equal(sameGroup.commandGroupState.pendingTimer, null, "同视觉步骤恢复后须清除挂起的空窗思考定时器");
      assert.equal(sameGroup.commandGroupState.title.textContent, "正在运行命令");

      // 2c) 压缩锁/审批锁时即使外层 node.open 为 false 也须收敛 .running 分组并清理 pendingTimer
      const tLock = {
        id: "turn-lock",
        items: [tool("l1", "读取文件 · a.js", "running"), tool("l2", "读取文件 · b.js", "running")],
      };
      tLock.items[1].status = "running";
      const actLock = activityMod.renderActivity(tLock, tLock.items, true, false, renderDetail, true, null, null);
      const lockGroup = actLock.querySelector(".activity-body").firstChild;
      assert.equal(lockGroup.classList.contains("running"), true);
      advanceBy(50);
      tLock.items[0].status = "completed";
      tLock.items[1].desc = "读取文件 · b2.js";
      activityMod.renderActivity(tLock, tLock.items, true, false, renderDetail, true, null, null);
      assert.ok(lockGroup.commandGroupState.pendingTimer != null);
      actLock.open = false;
      locked = true;
      activityMod.renderActivity(tLock, tLock.items, true, false, renderDetail, true, null, null);
      assert.equal(lockGroup.classList.contains("running"), false, "压缩锁生效时即使外层折叠也须收敛运行态");
      assert.equal(lockGroup.commandGroupState.pendingTimer, null, "收敛后须清理挂起定时器");
      locked = false;

      // 2d) activity key 迁移复用 commandGroups 后，真实 history-view.js renderMessages 淘汰旧 key 不得误取消新 activity 仍在使用的分组过渡
      const { createWindowedTranscriptController } = await loader.importModule("features/conversation/windowed-transcript.js");
      const paneActivities = new Map();
      const migTurn = { id: "turn-mig", status: "inProgress", items: [tool("m-old", "读取文件 · old.js", "running")] };
      const migTurns = new Map([["turn-mig", migTurn]]);
      const paneCtx = {
        mode: "main",
        root: makeNode("div", "messages"),
        windowController: createWindowedTranscriptController(),
        threadId: "t-reg",
        backend: "antigravity",
        thread: threadObj,
        turns: migTurns,
        getSortedTurns: () => [migTurn],
        renderedItems: new Map(),
        renderedTurns: new Map(),
        renderedActivities: paneActivities,
        olderCursor: null,
        historyError: "",
        historyInitialized: true,
        followMessages: false,
        sessionPlan: null,
        creating: false,
        capabilities: { allowEdit: false, allowFork: false, allowCreating: false },
        isActiveThread: () => true,
        isReadOnly: () => false,
        compactionLocked: () => false,
        renderPlaceholder: () => makeNode("div"),
        scheduleMessages: noop,
        scheduleHistoryLoad: noop,
        loadHistory: asyncNoop,
      };
      historyViewMod.renderMessages(false, paneCtx);
      const migGroup = paneActivities.get("turn-mig:m-old").commandGroups.get("m-old");
      assert.ok(migGroup, "首帧应通过真实 renderMessages 登记 turn-mig:m-old 活动分组");
      advanceBy(50);
      // 首项变化导致 activity key 从 turn-mig:m-old 迁移为 turn-mig:m-head，且分组仍处于 420ms 停留期
      const newHead = tool("m-head", "读取文件 · head.js", "completed");
      const nextTool = tool("m-next", "读取文件 · next.js", "running");
      migTurn.items = [newHead, migTurn.items[0], nextTool];
      migTurn.items[1].status = "completed";
      historyViewMod.renderMessages(false, paneCtx);
      assert.equal(paneActivities.has("turn-mig:m-old"), false, "旧 activity key 应已被 history-view.js 淘汰清理");
      const migratedAct = paneActivities.get("turn-mig:m-head");
      const migratedGroup = migratedAct?.node.querySelector(".activity-body").firstChild;
      assert.equal(migratedGroup, migGroup, "同组应被迁移复用");
      assert.ok(migratedGroup.commandGroupState.pendingTimer != null, "旧 activity key 淘汰时不得误取消已迁移到新 activity 的分组过渡");

      // 2e) thinking(含行内 <code> 子节点) -> 同文本非 thinking 在 reducedMotion 下须清空子元素；离线节点不产生退场层；同图标退场在 reducedMotion 下被清理
      const rtGroup = renderGroup("turn-rt", [{ id: "r-code", type: "reasoning", summary: ["`cargo test`"], status: "running" }], true);
      assert.equal(rtGroup.commandGroupState.title.childElementCount, 1);
      reducedMotion = true;
      renderGroup(
        "turn-rt",
        [{ id: "r-code", type: "reasoning", summary: ["`cargo test`"], status: "completed" }, tool("plain", "cargo test", "running")],
        true,
      );
      assert.equal(rtGroup.commandGroupState.title.childElementCount, 0, "同文本从 markdown 思考切到纯文本步骤时须清理残留 <code> 子节点");
      assert.equal(rtGroup.commandGroupState.title.textContent, "cargo test");

      reducedMotion = false;
      const detachedGroup = renderGroup("turn-det", [tool("d1", "读取文件 · d1.js", "running")], true);
      advanceBy(500);
      detachedGroup.isConnected = false;
      renderGroup("turn-det", [tool("d1", "读取文件 · d1.js", "completed"), tool("d2", "读取文件 · d2.js", "running")], true);
      assert.equal(
        detachedGroup.commandGroupState.titleStage.children.some(c => c.classList.contains("is-exiting")),
        false,
        "未挂载节点的切换不得生成退场层",
      );

      const iconGroup = renderGroup("turn-icon", [tool("i1", "读取文件 · i1.js", "running", "eye")], true);
      advanceBy(500);
      renderGroup(
        "turn-icon",
        [tool("i1", "读取文件 · i1.js", "completed"), { id: "i2", type: "commandExecution", command: "echo 1", status: "running" }],
        true,
      );
      assert.equal(
        iconGroup.commandGroupState.visual.children.some(c => c.classList.contains("is-exiting")),
        true,
      );
      reducedMotion = true;
      renderGroup(
        "turn-icon",
        [tool("i1", "读取文件 · i1.js", "completed"), { id: "i2", type: "commandExecution", command: "echo 2", status: "completed" }],
        false,
      );
      assert.equal(
        iconGroup.commandGroupState.visual.children.some(c => c.classList.contains("is-exiting")),
        false,
        "降级直出时同图标也须清理未完成的图标退场层",
      );

      // 2f) 第 2 轮回归：退场字体继承一致性、groupWidth - 40 精确宽度锁定、无 id 思考项直通流式、以及外层收起且 working=true 时冲刷挂起定时器
      assert.equal(
        sheet.hasDeclaration(".command-group-title.markdown-inline code", "font-family", /^var\(--code-font-family\b/),
        true,
        "退场层行内代码须与现行 .markdown-inline code 共用自定义代码字体与字重规则",
      );
      assert.equal(
        sheet.hasDeclaration(".command-group-title.is-exiting code", "font-family", /^var\(--code-font-family\b/),
        true,
        "退场层行内代码须与现行 .markdown-inline code 共用自定义代码字体与字重规则",
      );
      reducedMotion = false;
      const widthGroup = renderGroup("turn-width", [tool("w1", "这是一段很长很长用来撑满容器宽度的工具读取说明文字", "running", "eye")], true);
      widthGroup.getBoundingClientRect = () => ({ width: 200, height: 26 });
      advanceBy(500);
      renderGroup("turn-width", [tool("w1", "这是一段很长很长用来撑满容器宽度的工具读取说明文字", "completed"), tool("w2", "短文案", "running", "eye")], true);
      const exitingTitle = widthGroup.commandGroupState.titleStage.children.find(c => c.classList.contains("is-exiting"));
      assert.equal(exitingTitle?.style.width, "160px", "退场层最大锁定宽度须扣除 16+6+6+12=40px 固定列宽，避免压过右侧箭头");

      advanceBy(300);
      const idlessItems = [{ type: "reasoning", summary: ["无 ID 思考首段"], status: "running" }];
      const idlessGroup = renderGroup("turn-idless", idlessItems, true);
      const idlessTitleNode = idlessGroup.commandGroupState.title;
      advanceBy(100);
      idlessItems[0].summary = ["无 ID 思考首段继续追加"];
      renderGroup("turn-idless", idlessItems, true);
      assert.equal(idlessGroup.commandGroupState.title, idlessTitleNode, "无 id 的同项思考流式追加也须原地直通复用节点");
      assert.equal(idlessGroup.commandGroupState.title.textContent, "无 ID 思考首段继续追加");
      assert.equal(
        idlessGroup.commandGroupState.titleStage.children.some(c => c.classList.contains("is-exiting")),
        false,
      );

      const foldTurn = {
        id: "turn-fold",
        items: [tool("f1", "读取文件 · f1.js", "running"), tool("f2", "读取文件 · f2.js", "running")],
      };
      const foldAct = activityMod.renderActivity(foldTurn, foldTurn.items, true, false, renderDetail, true, null, null);
      const foldGroup = foldAct.querySelector(".activity-body").firstChild;
      advanceBy(50);
      foldTurn.items[0].status = "completed";
      foldTurn.items[1].desc = "读取文件 · f2-next.js";
      activityMod.renderActivity(foldTurn, foldTurn.items, true, false, renderDetail, true, null, null);
      assert.ok(foldGroup.commandGroupState.pendingTimer != null);
      // 模拟恢复态或手动将外层折叠（collapsible=true, manualOpen=false）且 working=true
      foldAct.open = false;
      activityMod.renderActivity(foldTurn, foldTurn.items, true, true, renderDetail, true, null, null);
      assert.equal(foldGroup.commandGroupState.pendingTimer, null, "外层收起时须立即冲刷挂起定时器，不得在隐藏容器内滞留");
      assert.equal(foldGroup.commandGroupState.title.textContent, "读取文件 · f2-next.js");
    },
    { globals },
  );
});

function createQuestionCardMocks16(makeNode, button, icon) {
  return mockModules(
    [
      "attachments",
      "channels",
      "displayLabels",
      "markdown",
      "dialog",
      "notice",
      "coreActions",
      "approvalRequests",
      "claudeNotices",
      "composerMenus",
      "fileMentions",
      "sendState",
      "streamPacer",
      "transcriptEvents",
      "messageEdit",
      "toolOutput",
      "capabilities",
    ],
    {
      dom: { $: (sel, root) => root?.querySelector?.(sel) || null, button, element: makeNode },
      icons: { icon },
      paneRegistry: { readMainSessionState: () => ({ selectedId: "t-qr", thread: null }) },
      coreState: { session: { device: { id: "dev-1" } } },
      approvalDeck: {
        applyCompactApprovalDeck: (root, cards) => {
          root.replaceChildren(...cards);
        },
      },
      approvalState: {
        blockingApprovalIdentity: (_tid, req) => req.id,
        blockingRequestState: () => ({ epoch: 1, sourceVersion: 1 }),
      },
      turnError: { renderActivityErrorItem: () => makeNode("div") },
      itemPresentation: {
        genericToolPresentation: () => ({ icon: "tools", description: "工具" }),
        reconcileChildren(parent, children) {
          parent.replaceChildren(...children);
        },
        renderTranscriptEvent: () => makeNode("div"),
      },
      media: {
        messageImage: (_asset, alt, src) => makeNode("a", "message-image-link", `${alt}:${src}`),
        renderImageViewItem: () => makeNode("div"),
        setMarkdown(node, text) {
          node.textContent = text;
        },
      },
      subagents: { renderSubagentItem: () => makeNode("div") },
      toolInfo: { commandText: () => "", renderSkillReadItem: () => makeNode("div") },
      userContent: { userDisplayContent: item => ({ text: "", questionReplies: item._replies }) },
      render: { renderMessageQuotesBar: () => null },
    },
  );
}

function buildQuestionCardFixtures16() {
  const manyOptions = Array.from({ length: 35 }, (_, idx) => `选项${idx + 1}`);
  return {
    agyItem: {
      type: "dynamicToolCall",
      source: "antigravity",
      tool: "ask_question",
      status: "completed",
      arguments: {
        questions: JSON.stringify([
          { question: "1. 技术栈基线？", options: ["(Recommended) 原生 ES Module", "React"] },
          {
            question: "2. 校验范围？",
            is_multi_select: true,
            options: ["(Recommended) 保留原 DOM 复用, 避免打断 hover", "启用 320ms 空窗宽限"],
          },
          { question: "3. 额外说明？", options: [] },
        ]),
      },
      questionAnswers: [
        { question: "1. 技术栈基线？", answer: "(Recommended) 原生 ES Module" },
        {
          question: "2. 校验范围？",
          answer: "(Recommended) 保留原 DOM 复用, 避免打断 hover, 启用 320ms 空窗宽限, 补测窄屏",
        },
        { question: "3. 额外说明？", answer: null },
      ],
    },
    claudeItem: {
      type: "dynamicToolCall",
      source: "claude",
      tool: "AskUserQuestion",
      status: "completed",
      arguments: {
        questions: [{ header: "交互策略", question: "空窗如何处理？", options: [{ label: "延迟 320ms (Recommended)" }] }],
      },
      questionAnswers: [{ question: "空窗如何处理？", answer: "延迟 320ms (Recommended)", images: [{ url: "inline:pic1" }] }],
      remoteImages: [{ source: "inline:pic1", url: "/api/images/pic1" }],
    },
    dupQItem: {
      type: "dynamicToolCall",
      source: "antigravity",
      tool: "ask_question",
      status: "completed",
      arguments: {
        questions: [
          { header: "前端", question: "确认范围？", options: [{ title: "React" }, { text: "Vue" }] },
          { header: "确认范围？", question: "确认范围？", is_multi_select: true, options: ["单测", "集成"] },
        ],
      },
      questionAnswers: [
        { question: "确认范围？", answer: "React, 仅改样式" },
        { question: "确认范围？", answer: "单测, 集成, " },
      ],
    },
    freeProseItem: {
      type: "dynamicToolCall",
      source: "antigravity",
      tool: "ask_question",
      status: "completed",
      arguments: {
        questions: [
          { question: "方案选择？", options: ["方案 A", "方案 B"] },
          { question: "自由说明？", options: [] },
        ],
      },
      questionAnswers: [
        { question: "方案选择？", answer: "自定义路线 — 优先兼容旧版（推荐）" },
        { question: "自由说明？", answer: "先做检查 — 再跑回归" },
      ],
    },
    manyItem: {
      type: "dynamicToolCall",
      source: "claude",
      tool: "AskUserQuestion",
      status: "completed",
      arguments: { questions: [{ question: "全选？", multiSelect: true, options: ["选项1", ...manyOptions] }] },
      questionAnswers: [{ question: "全选？", answer: `${manyOptions.slice(0, 34).join(", ")}, , ${manyOptions[34]}, ` }],
    },
  };
}

test("三实例问答卡片与已回答气泡方案 A：推荐徽标跟随原文位置（前置/后置）、header 标签、说明拆层与多选逗号防误拆", async () => {
  const sheet = loadHarnessCss();
  assert.equal(sheet.hasDeclaration(".question-rec-badge--prefix", "margin-left", "0"), true);
  assert.equal(sheet.hasDeclaration(".question-rec-badge--prefix", "margin-right", "5px"), true);
  assert.ok(sheet.getDeclarations(".user-reply-question").size > 0, "缺少 .user-reply-question 样式");
  assert.equal(sheet.hasAnyDeclaration(".user-reply-question", "white-space", "nowrap"), false, "方案 A 长题干须自然折行，不再单行强制省略");
  assert.equal(sheet.hasDeclaration(".user-question-reply + .user-question-reply", "border-top", /^1px solid\b/), true);
  assert.ok(sheet.findRules(".user-reply-header-tag").length > 0);
  assert.ok(sheet.findRules(".user-reply-note-tag").length > 0);
  assert.ok(sheet.findRules(".user-reply-desc").length > 0);

  const makeNode = (tag, className = "", text = null) => createAttrTestNode(tag, className, text, { disabled: false, style: {} });
  const button = (text, label, action, className = "") => Object.assign(makeNode("button", className, text), { action, title: label });
  const icon = name => makeNode("span", `ui-icon icon-${name}`);
  const fixtures = buildQuestionCardFixtures16();

  await withHarnessMocks(createQuestionCardMocks16(makeNode, button, icon), async loader => {
    const [formMod, questionReplyMod, itemsMod, approvalsMod] = await loadModules(loader, [
      "features/elicitation-form.js",
      "questionReply",
      "items",
      "approvals",
    ]);

    // 2) 提问卡片：AGY 表单前置 `(Recommended) ` 显示在文案前，后缀 `(Recommended)` / `（推荐）` 显示在文案后
    const card = makeNode("section");
    formMod.renderElicitationForm(
      card,
      makeNode("div"),
      {
        params: {
          nativeForm: true,
          questions: [
            {
              id: "q1",
              question: "技术栈基线？",
              kind: "singleSelect",
              options: [
                { value: "1", label: "(Recommended) 原生 ES Module — 零构建成本" },
                { value: "2", label: "React 方案 (Recommended)" },
                { value: "3", label: "（推荐）渐进迁移" },
                { value: "4", label: "（推荐）" },
              ],
            },
          ],
        },
      },
      new Map(),
      noop,
    );
    const choices = card.children[0].children[1].children;
    const opt0Title = choices[0].children[1].children[0];
    assert.equal(opt0Title.children.length, 2);
    assert.equal(opt0Title.children[0].className, "question-rec-badge question-rec-badge--prefix");
    assert.equal(opt0Title.children[0].textContent, "推荐");
    assert.equal(opt0Title.children[1].textContent, "原生 ES Module");
    assert.equal(choices[0].children[1].children[1].textContent, "零构建成本");
    assert.equal(choices[0].getAttribute("aria-label"), "原生 ES Module（推荐），零构建成本");
    const opt1Title = choices[1].children[1].children[0];
    assert.equal(opt1Title.children[0].textContent, "React 方案");
    assert.equal(opt1Title.children[1].className, "question-rec-badge");
    const opt2Title = choices[2].children[1].children[0];
    assert.equal(opt2Title.children[0].className, "question-rec-badge question-rec-badge--prefix");
    assert.equal(opt2Title.children[1].textContent, "渐进迁移");
    const opt3Title = choices[3].children[1].children[0];
    assert.equal(opt3Title.children.length, 1);
    assert.equal(opt3Title.children[0].textContent, "（推荐）");

    // 3) splitQuestionOptionDisplay 覆盖“ — ”左侧主体后缀推荐
    assert.deepEqual(formMod.splitQuestionOptionDisplay("仅提交源码 (Recommended) — 不推送不打包"), {
      label: "仅提交源码",
      description: "不推送不打包",
      recommended: true,
      recommendedPosition: "suffix",
    });

    // 4a) Antigravity：前置推荐、含内部逗号多选精准拆分不误拆 + 自由补充标签 + 未回答
    const agyReplies = questionReplyMod.claudeQuestionReplies(fixtures.agyItem);
    assert.equal(agyReplies[1].multi, true);
    assert.equal(agyReplies[1].options.length, 2);
    const agyPairs = questionReplyMod.renderClaudeQuestionReply(agyReplies, null, "antigravity").querySelectorAll(".user-question-reply");
    assert.equal(agyPairs.length, 3);
    const agyEntry0 = agyPairs[0].querySelector(".user-reply-entry");
    assert.equal(agyEntry0.children[0].className, "question-rec-badge question-rec-badge--prefix");
    assert.equal(agyEntry0.children[1].textContent, "原生 ES Module");
    const agyEntries1 = agyPairs[1].querySelectorAll(".user-reply-entry");
    assert.equal(agyEntries1.length, 3);
    assert.equal(agyEntries1[0].children[0].className, "user-reply-multi-dot");
    assert.equal(agyEntries1[0].children[1].className, "question-rec-badge question-rec-badge--prefix");
    assert.equal(agyEntries1[0].children[2].textContent, "保留原 DOM 复用, 避免打断 hover");
    assert.equal(agyEntries1[1].children[1].textContent, "启用 320ms 空窗宽限");
    assert.equal(agyEntries1[2].querySelector(".user-reply-note-tag").textContent, "补充");
    assert.match(agyEntries1[2].textContent, /补测窄屏/);
    assert.equal(agyPairs[2].querySelector(".user-reply-answer").classList.contains("unanswered"), true);
    assert.equal(agyPairs[2].querySelector(".user-reply-answer").textContent, "未回答");

    // 4b) Claude：header 轻标签 + 后缀推荐 + 图片附件
    const claudeNode = questionReplyMod.renderClaudeQuestionReply(questionReplyMod.claudeQuestionReplies(fixtures.claudeItem), null, "claude");
    assert.equal(claudeNode.querySelector(".user-reply-header-tag").textContent, "交互策略");
    assert.equal(claudeNode.querySelector(".user-reply-question-text").textContent, "空窗如何处理？");
    assert.equal(claudeNode.querySelector(".user-reply-question").hasAttribute("title"), false);
    const claudeEntry = claudeNode.querySelector(".user-reply-entry");
    assert.equal(claudeEntry.children[0].textContent, "延迟 320ms");
    assert.equal(claudeEntry.children[1].className, "question-rec-badge", "Claude 后缀推荐须保持后置");
    assert.ok(claudeNode.querySelector(".message-image-link"), "Claude 回答附图须保留");

    // 4c) Codex：通过 items.js renderItem 复用同一方案 A 渲染
    const codexNode = itemsMod.renderItem(
      { id: "u-codex-q", type: "userMessage", _replies: [{ question: "构建产物范围？", answer: "仅提交源码 — 不执行推送与安装包构建 (Recommended)" }] },
      null,
      false,
      false,
    );
    const codexEntry = codexNode.querySelector(".user-reply-entry");
    assert.equal(codexEntry.children[0].textContent, "仅提交源码");
    assert.equal(codexEntry.children[1].className, "question-rec-badge");
    assert.equal(codexNode.querySelector(".user-reply-desc").textContent, "不执行推送与安装包构建");
    assert.equal(codexNode.querySelector(".user-reply-question").hasAttribute("title"), false);

    // 4d) Codex 异步问答提问卡片
    const approvalRoot = makeNode("div", "approval-area");
    approvalsMod.renderApprovals({
      root: approvalRoot,
      thread: {
        id: "t-codex",
        requests: [
          {
            id: "req-codex",
            method: "remote/requestUserInputAsync",
            params: {
              questions: [{ id: "q-async", question: "构建策略？", options: [{ label: "(Recommended) 仅编客户端" }, { label: "完整安装包 (Recommended)" }] }],
            },
          },
        ],
      },
    });
    const codexOptLabels = approvalRoot.querySelectorAll(".question-option-label");
    assert.equal(codexOptLabels.length, 2);
    assert.equal(codexOptLabels[0].children[0].className, "question-rec-badge question-rec-badge--prefix", "Codex 异步问答前置推荐须在左侧");
    assert.equal(codexOptLabels[0].children[1].textContent, "仅编客户端");
    assert.equal(codexOptLabels[1].children[0].textContent, "完整安装包");
    assert.equal(codexOptLabels[1].children[1].className, "question-rec-badge", "Codex 异步问答后缀推荐须在右侧");

    // 5) 边界回归
    assert.deepEqual(
      formMod.splitQuestionOptionDisplay("普通方案 — 仅在无法使用（推荐）方案时选择"),
      { label: "普通方案", description: "仅在无法使用（推荐）方案时选择", recommended: false, recommendedPosition: null },
      "说明正文自然包含“（推荐）”时不得误判为推荐项或删字",
    );
    assert.deepEqual(formMod.splitQuestionOptionDisplay("原生脚本（推荐） — 零依赖"), {
      label: "原生脚本",
      description: "零依赖",
      recommended: true,
      recommendedPosition: "suffix",
    });
    assert.deepEqual(formMod.splitQuestionOptionDisplay("  (Recommended) 快速编译  "), {
      label: "快速编译",
      description: "",
      recommended: true,
      recommendedPosition: "prefix",
    });

    const dupReplies = questionReplyMod.claudeQuestionReplies(fixtures.dupQItem);
    assert.equal(dupReplies[0].header, "前端");
    assert.equal(dupReplies[0].multi, false);
    assert.deepEqual([...dupReplies[0].options], ["React", "Vue"]);
    assert.equal(dupReplies[1].multi, true);
    const dupPairs = questionReplyMod.renderClaudeQuestionReply(dupReplies, null, "antigravity").querySelectorAll(".user-question-reply");
    assert.equal(dupPairs[0].querySelector(".user-reply-header-tag").textContent, "前端");
    const dupEntries0 = dupPairs[0].querySelectorAll(".user-reply-entry");
    assert.equal(dupEntries0.length, 2);
    assert.equal(dupEntries0[0].querySelector(".user-reply-multi-dot"), null);
    assert.equal(dupEntries0[0].textContent, "React");
    assert.equal(dupEntries0[1].querySelector(".user-reply-note-tag").textContent, "补充");
    assert.match(dupEntries0[1].textContent, /仅改样式/);
    assert.equal(dupPairs[1].querySelector(".user-reply-header-tag"), null);
    const dupEntries1 = dupPairs[1].querySelectorAll(".user-reply-entry");
    assert.equal(dupEntries1.length, 2);
    assert.equal(dupEntries1[1].children[1].textContent, "集成");

    const freeProseNode = questionReplyMod.renderClaudeQuestionReply(questionReplyMod.claudeQuestionReplies(fixtures.freeProseItem), null, "antigravity");
    assert.equal(freeProseNode.querySelectorAll(".user-reply-desc").length, 0, "未命中已知选项的自由输入不得误拆为 .user-reply-desc");
    assert.equal(freeProseNode.querySelectorAll(".question-rec-badge").length, 0, "未命中已知选项的自由输入不得误提取推荐徽标");
    assert.equal(freeProseNode.querySelectorAll(".user-reply-entry")[0].textContent, "自定义路线 — 优先兼容旧版（推荐）");
    assert.equal(freeProseNode.querySelectorAll(".user-reply-entry")[1].textContent, "先做检查 — 再跑回归");

    const codexMultiLineNode = itemsMod.renderItem(
      { id: "u-codex-multiline", type: "userMessage", _replies: [{ question: "补充要求？", answer: "第一行：保持默认\n第二行：不要改动 — 保留原有配置" }] },
      null,
      false,
      false,
    );
    assert.equal(codexMultiLineNode.querySelector(".user-reply-desc"), null, "多行自由输入不得按“ — ”误拆为说明");
    assert.equal(codexMultiLineNode.querySelector(".user-reply-entry").textContent, "第一行：保持默认\n第二行：不要改动 — 保留原有配置");

    const manyNode = questionReplyMod.renderClaudeQuestionReply(questionReplyMod.claudeQuestionReplies(fixtures.manyItem), null, "claude");
    assert.equal(manyNode.querySelectorAll(".user-reply-entry").length, 35, "超过 32 项多选与冗余逗号应完整解析且不漏入补充");
  });
});

function createBuiltinThemeFetchMock(manifest, docs) {
  const nordDoc = {
    schemaVersion: 1,
    id: "nord-frost",
    label: "Nord Frost",
    colors: {
      light: { background: "#eceff4", foreground: "#2e3440", accent: "#5e81ac", contrast: 45 },
      dark: { background: "#2e3440", foreground: "#eceff4", accent: "#88c0d0", button: "#a3be8c", contrast: 60 },
    },
  };
  const filesByUrl = new Map([
    [
      "/themes/index.json",
      {
        schemaVersion: 1,
        defaultTheme: "elver",
        themes: [...manifest.themes, { id: "broken-theme", file: "broken-theme.json" }, { id: "nord-frost", file: "nord-frost.json" }],
      },
    ],
    ["/themes/elver.json", docs.elver],
    ["/themes/chatgpt.json", docs.chatgpt],
    ["/themes/vscode-plus.json", docs["vscode-plus"]],
    ["/themes/broken-theme.json", { schemaVersion: 1, id: "broken-theme", label: "Broken", colors: {} }],
    ["/themes/nord-frost.json", nordDoc],
  ]);
  return async url => {
    if (!filesByUrl.has(url))
      return {
        ok: false,
        status: 404,
        async json() {
          return {};
        },
      };
    return {
      ok: true,
      status: 200,
      async json() {
        return structuredClone(filesByUrl.get(url));
      },
    };
  };
}

function buildThemeStoragePayloads() {
  return {
    legacyCustom: JSON.stringify({
      theme: "dark",
      themePreset: "vscode-plus",
      palettes: {
        elver: { light: { button: "#123456", contrast: 0 } },
        "vscode-plus": { dark: { button: "#abcdef", contrast: 100 } },
      },
    }),
    pollutedFallback: JSON.stringify({
      theme: "light",
      themeMode: "auto",
      themePreset: "elver",
      palettes: {
        elver: {
          light: { background: "#ffffff", foreground: "#1f1f1f", accent: "#171717", button: "#16a34a", contrast: 45 },
          dark: { background: "#171717", foreground: "#ededed", accent: "#ededed", button: "#16a34a", contrast: 60 },
        },
        "vscode-plus": { light: { accent: "#225588" } },
      },
    }),
    manualSingleAccent: JSON.stringify({
      theme: "light",
      themePreset: "elver",
      palettes: {
        elver: {
          light: { background: "#ffffff", foreground: "#1a1c1f", accent: "#171717", button: "#16a34a", contrast: 45 },
          dark: { background: "#222222", foreground: "#d4d4d4", accent: "#0078d4", button: "#16a34a", contrast: 60 },
        },
      },
    }),
  };
}

test("内置主题从 assets/harness/themes/*.json 文件储存与加载，支持标准协议校验、序列化与动态扩展", async () => {
  await withHarnessMocks(
    mockModules(["diagnostics", "platform"]),
    async loader => {
      const freshThemeMod = await loader.importModule("features/appearance/theme.js");
      freshThemeMod.resetAppearanceThemeRegistry();
      assert.equal(freshThemeMod.builtinThemesLoaded, false);
      const initialThemes = freshThemeMod.listAppearanceThemes();
      assert.equal(
        initialThemes.some(item => item.label === "VS Code Plus" || item.id === "vscode-plus"),
        false,
        "未加载 themes/*.json 前 theme.js 不得硬编码 VS Code Plus 等正式主题",
      );
      assert.doesNotMatch(JSON.stringify(freshThemeMod.fallbackThemePalette), /#16a34a|#1a1c1f/i, "紧急回退色板不得硬编码各套正式 JSON 主题配色");
    },
    { globals: { localStorage: createMemoryStorage(), matchMedia: () => ({ matches: false }) } },
  );

  // 1) 真实磁盘上的 index.json 与 3 套主题 JSON 文件校验
  const themesDir = new URL("../../assets/harness/themes/", import.meta.url);
  const rawManifest = JSON.parse(await readFile(new URL("index.json", themesDir), "utf8"));
  const themeFiles = await import("../../assets/harness/features/appearance/theme-files.js");
  const manifest = themeFiles.parseThemeManifest(rawManifest);
  assert.equal(manifest.defaultTheme, "elver");
  assert.deepEqual(
    manifest.themes.map(item => item.id),
    ["elver", "chatgpt", "vscode-plus"],
  );
  const rawThemeDocs = await Promise.all(manifest.themes.map(async entry => JSON.parse(await readFile(new URL(entry.file, themesDir), "utf8"))));
  const docs = Object.fromEntries(
    rawThemeDocs.map(raw => {
      const parsed = themeFiles.parseThemeDocument(raw, { expectedId: raw.id });
      assert.deepEqual(
        themeFiles.parseThemeDocument(themeFiles.serializeThemeDocument(parsed), { expectedId: raw.id }),
        parsed,
        `${raw.id}.json 序列化后须可无损重新解析`,
      );
      return [parsed.id, parsed];
    }),
  );
  assert.deepEqual(docs.elver.colors, {
    light: { background: "#ffffff", foreground: "#1a1c1f", accent: "#0078d4", button: "#16a34a", contrast: 45 },
    dark: { background: "#222222", foreground: "#d4d4d4", accent: "#0078d4", button: "#16a34a", contrast: 60 },
  });
  assert.deepEqual(docs.chatgpt.colors, {
    light: { background: "#ffffff", foreground: "#1f1f1f", accent: "#171717", contrast: 45 },
    dark: { background: "#171717", foreground: "#ededed", accent: "#ededed", contrast: 60 },
  });
  assert.deepEqual(docs["vscode-plus"].colors, {
    light: { background: "#ffffff", foreground: "#3b3b3b", accent: "#0078d4", contrast: 45 },
    dark: { background: "#1f1f1f", foreground: "#cccccc", accent: "#0078d4", contrast: 60 },
  });

  // 2) 非法主题文件与清单须明确拒绝
  assert.throws(() => themeFiles.parseThemeDocument("{bad json"), /有效的 JSON/);
  assert.throws(() => themeFiles.parseThemeDocument({ ...docs.elver, schemaVersion: 99 }), /不支持的主题文件版本/);
  assert.throws(() => themeFiles.parseThemeDocument({ ...docs.elver, id: "../evil" }), /主题标识无效/);
  assert.throws(() => themeFiles.parseThemeDocument({ ...docs.elver, label: "  " }), /主题名称不能为空/);
  assert.throws(
    () => themeFiles.parseThemeDocument({ ...docs.elver, colors: { ...docs.elver.colors, light: { ...docs.elver.colors.light, background: "#fff" } } }),
    /#RRGGBB/,
  );
  assert.throws(
    () => themeFiles.parseThemeDocument({ ...docs.elver, colors: { ...docs.elver.colors, dark: { ...docs.elver.colors.dark, contrast: 101 } } }),
    /contrast/,
  );
  assert.throws(
    () => themeFiles.parseThemeManifest({ schemaVersion: 1, defaultTheme: "elver", themes: [{ id: "elver", file: "../elver.json" }] }),
    /主题文件名称无效/,
  );
  assert.throws(
    () => themeFiles.parseThemeManifest({ schemaVersion: 1, defaultTheme: "missing", themes: [{ id: "elver", file: "elver.json" }] }),
    /默认主题标识/,
  );

  // 3) 模拟新增第 4 套主题文件、单文件损坏容错与全失败安全降级
  const mockFetch = createBuiltinThemeFetchMock(manifest, docs);
  const payloads = buildThemeStoragePayloads();
  const disk = createMemoryStorage();
  await withHarnessMocks(
    mockModules(["diagnostics", "platform"]),
    async loader => {
      const [tfMod, themeMod] = await loadModules(loader, ["themeFiles", "theme"]);
      disk.setItem("elves-web-appearance", payloads.legacyCustom);
      themeMod.setAppearance(themeMod.readAppearance());
      assert.equal(tfMod.builtinThemesLoaded, false);
      assert.equal(themeMod.appearance.themePreset, "vscode-plus");
      assert.equal(themeMod.appearance.colors.dark.button, "#abcdef");
      const preLoadSaved = themeMod.localAppearance();
      assert.equal(preLoadSaved.palettes.elver?.dark, undefined);
      assert.equal(preLoadSaved.palettes.elver?.light?.button, "#123456");

      const loadedResult = await tfMod.loadBuiltinThemes({ fetchImpl: mockFetch });
      assert.equal(loadedResult.ok, true);
      assert.equal(loadedResult.failed.length, 1);
      assert.equal(loadedResult.failed[0].id, "broken-theme");
      assert.deepEqual(
        Array.from(tfMod.listAppearanceThemes(), item => item.id),
        ["elver", "chatgpt", "vscode-plus", "nord-frost"],
      );

      themeMod.reconcileAppearanceWithThemes();
      const merged = themeMod.appearance;
      assert.equal(merged.themePreset, "vscode-plus");
      assert.equal(merged.colors.dark.button, "#abcdef");
      assert.equal(merged.colors.dark.contrast, 100);
      assert.equal(merged.colors.dark.background, "#1f1f1f", "未自定义的背景须来自 vscode-plus.json");
      assert.equal(merged.palettes.elver.light.button, "#123456", "保留其他主题已自定义的按钮色");
      assert.equal(merged.palettes.elver.dark.button, "#16a34a", "未自定义的 Elver 深色按钮须还原自 elver.json，不被兜底色污染");
      assert.equal(merged.palettes.elver.dark.background, "#222222");
      assert.equal(merged.palettes["nord-frost"].dark.accent, "#88c0d0", "扩展主题 JSON 须自动进入可用色板");

      tfMod.upsertAppearanceTheme({
        schemaVersion: 1,
        id: "custom-sunset",
        label: "Custom Sunset",
        colors: {
          light: { background: "#fff7ed", foreground: "#431407", accent: "#ea580c", contrast: 45 },
          dark: { background: "#1c1917", foreground: "#fafaf9", accent: "#fb923c", contrast: 60 },
        },
      });
      assert.equal(themeMod.selectAppearanceThemePreset("custom-sunset"), true);
      assert.equal(themeMod.appearance.colors.dark.accent, "#fb923c");
      assert.equal(tfMod.removeAppearanceTheme("elver"), false, "内置主题不可删除");
      assert.equal(tfMod.removeAppearanceTheme("custom-sunset"), true, "自定义主题允许移除");

      tfMod.resetAppearanceThemeRegistry();
      const failedResult = await tfMod.loadBuiltinThemes({
        fetchImpl: async () => ({
          ok: false,
          status: 503,
          async json() {
            return {};
          },
        }),
        force: true,
      });
      assert.equal(failedResult.ok, false);
      assert.equal(tfMod.builtinThemesLoaded, false);
    },
    { globals: { localStorage: disk, matchMedia: () => ({ matches: false }) } },
  );

  // 3f-3i) 冷启动还原、加载前恢复默认、污染自愈与单项手改保留
  const freshDisk = createMemoryStorage();
  await withHarnessMocks(
    mockModules(["diagnostics", "platform"]),
    async loader => {
      const [tfMod, themeMod] = await loadModules(loader, ["themeFiles", "theme"]);
      assert.equal((await tfMod.loadBuiltinThemes({ fetchImpl: mockFetch })).ok, true);
      themeMod.reconcileAppearanceWithThemes();
      assert.deepEqual(
        structuredClone(themeMod.appearance.palettes.elver),
        docs.elver.colors,
        "首次冷启动加载 elver.json 后明暗配色必须与 elver.json 完全一致，不得残留 #171717/#1f1f1f 兜底色",
      );
      assert.deepEqual(structuredClone(themeMod.appearance.colors), docs.elver.colors);
      assert.equal(themeMod.consumeRepairedThemeFallback(), false, "干净首次启动不触发污染自愈标记");

      tfMod.resetAppearanceThemeRegistry();
      themeMod.clearPendingThemeOverrides();
      themeMod.setAppearance(themeMod.defaultAppearance("light"));
      await tfMod.loadBuiltinThemes({ fetchImpl: mockFetch, force: true });
      themeMod.reconcileAppearanceWithThemes();
      assert.deepEqual(
        structuredClone(themeMod.appearance.palettes.elver),
        docs.elver.colors,
        "加载前恢复默认外观后再合并内置主题，仍须保留 elver.json 真实配色",
      );

      tfMod.resetAppearanceThemeRegistry();
      freshDisk.setItem("elves-web-appearance", payloads.pollutedFallback);
      themeMod.setAppearance(themeMod.readAppearance());
      await tfMod.loadBuiltinThemes({ fetchImpl: mockFetch, force: true });
      themeMod.reconcileAppearanceWithThemes();
      assert.equal(themeMod.consumeRepairedThemeFallback(), true, "命中兜底色污染指纹时须触发自愈写回标记");
      assert.equal(themeMod.appearance.themeMode, "auto", "自愈不得丢弃用户已保存的自动明暗模式");
      assert.deepEqual(structuredClone(themeMod.appearance.palettes.elver), docs.elver.colors, "被污染的 Elver 配色须自动还原为 elver.json");
      assert.equal(themeMod.appearance.palettes["vscode-plus"].light.accent, "#225588", "自愈不得影响其他主题的自定义颜色");

      tfMod.resetAppearanceThemeRegistry();
      freshDisk.setItem("elves-web-appearance", payloads.manualSingleAccent);
      themeMod.setAppearance(themeMod.readAppearance());
      await tfMod.loadBuiltinThemes({ fetchImpl: mockFetch, force: true });
      themeMod.reconcileAppearanceWithThemes();
      assert.equal(themeMod.consumeRepairedThemeFallback(), false, "用户真实手动改色不得误判为兜底污染");
      assert.equal(themeMod.appearance.palettes.elver.light.accent, "#171717", "保留用户手动设置的浅色强调色");
    },
    { globals: { localStorage: freshDisk, matchMedia: () => ({ matches: false }) } },
  );
});

test("[ARCH-R45 r45-23-3] workspace-preview.js::openImagePreviewDialog 表驱动校验独立窗与主页面参数及超时清理", async () => {
  const dom = createMiniDom();
  const activeTimerIds = new Set();
  let timerSeq = 1;
  const validPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  await withHarnessMocks(
    createWorkspacePreviewMocks16(dom, { safeInlineImageSource: s => s, onOpenImagePreview: noop }),
    async loader => {
      const { openImagePreviewDialog } = await loader.importModule("workspace-preview.js");
      const cases = [
        { name: "独立预览窗模式无 loading 仅设超时", loadingDelayMs: 0, crossOrigin: "", expectLoading: false, expectTimers: 1 },
        { name: "主页面模式启用 150ms loading 与跨源钩子", loadingDelayMs: 150, crossOrigin: "anonymous", expectLoading: true, expectTimers: 2 },
      ];
      for (const entry of cases) {
        activeTimerIds.clear();
        const hooks = [];
        const handle = openImagePreviewDialog({
          image: { alt: "示例图" },
          src: validPng,
          crossOrigin: entry.crossOrigin,
          loadingDelayMs: entry.loadingDelayMs,
          onBeforeOpen: () => hooks.push("before"),
          onDialogCreated: () => hooks.push("created"),
          onOpen: () => hooks.push("open"),
          onClose: () => hooks.push("close"),
        });
        const dialog = dom.document.querySelector("#image-preview-dialog");
        assert.equal(dialog.classList.contains("media-preview-loading"), entry.expectLoading, entry.name);
        assert.equal(Boolean(dialog.querySelector(".media-preview-loading-indicator")), entry.expectLoading, entry.name);
        assert.equal(dialog.querySelector("img").crossOrigin || "", entry.crossOrigin, entry.name);
        assert.equal(activeTimerIds.size, entry.expectTimers, entry.name);
        handle.close();
        assert.equal(activeTimerIds.size, 0, `${entry.name} 关闭应清理全部定时器`);
        assert.deepEqual(hooks, ["before", "created", "open", "close"], entry.name);
      }
    },
    {
      globals: {
        document: dom.document,
        window: dom.window,
        location: { origin: "http://127.0.0.1:45223", pathname: "/" },
        getComputedStyle: dom.window.getComputedStyle,
        setTimeout: () => {
          const timerId = timerSeq++;
          activeTimerIds.add(timerId);
          return timerId;
        },
        clearTimeout: timerId => activeTimerIds.delete(timerId),
      },
    },
  );
});
