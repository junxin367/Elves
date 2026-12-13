import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { CdpClient } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { createHarnessModuleLoader } from "./harness-esm-loader.mjs";
import { createTestDocument, eventHandlers, TestElement } from "./harness-ui-state/element.mjs";
import { cleanupStack, localWindow, nextTick, utf8JsonResponse } from "./harness-ui-state/fixtures.mjs";
import { moduleLoader } from "./harness-ui-state/modules.mjs";

const noop = () => {};
const registerCleanup = cleanupStack();
const loadFixture = moduleLoader(createHarnessModuleLoader, registerCleanup);

class PreviewElement extends TestElement {
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {}
  scrollIntoView() {}
  click(event = {}) {
    if (this.disabled) return;
    const evt = { type: "click", target: this, currentTarget: this, preventDefault: noop, stopPropagation: noop, ...event };
    this.onclick?.(evt);
    for (const fn of [...(this.listeners.get("click") || [])]) fn(evt);
  }
  getBoundingClientRect() {
    return { top: 0, bottom: 800, left: 0, right: 1200, width: 1200, height: 800 };
  }
}

function createHtmlPreviewDomEnv() {
  const doc = createTestDocument(PreviewElement, {}, eventHandlers());
  const hist = {
    state: null,
    pushState(state) {
      this.state = state;
    },
    replaceState(state) {
      this.state = state;
    },
    back: noop,
  };
  const win = {
    ...localWindow(),
    innerWidth: 1280,
    innerHeight: 800,
    document: doc,
    history: hist,
    getComputedStyle: el => ({ overflowY: el?.overflowY || "visible" }),
    requestAnimationFrame: fn => {
      fn();
      return 1;
    },
    cancelAnimationFrame: noop,
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: id => globalThis.clearTimeout(id),
    ...eventHandlers(),
  };
  return {
    document: doc,
    window: win,
    element: (tag, cls = "", text = "") => {
      const el = doc.createElement(tag);
      if (cls) el.className = cls;
      if (text) el.textContent = text;
      return el;
    },
  };
}

async function mountHtmlSessionFiles({ request, workspaceHtmlPreview = true, deviceId = "dev-desktop-1", threadId = "thread-html-1", fetchImpl = null } = {}) {
  const dom = createHtmlPreviewDomEnv();
  const workspace = dom.element("div", "workspace");
  const trigger = dom.element("button");
  dom.document.body.append(workspace, trigger);

  let currentContext = {
    deviceId,
    threadId,
    projectId: "proj-html-1",
    connected: true,
    workspaceFilePreview: true,
    workspaceHtmlPreview,
  };

  const globals = {
    document: dom.document,
    window: dom.window,
    location: dom.window.location,
    history: dom.window.history,
    Element: PreviewElement,
    getComputedStyle: dom.window.getComputedStyle,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  };

  const loader = loadFixture(
    ["attachments", "fileIcons", "popup"],
    {
      filePreview: {
        validFileWindow: v => Boolean(v && typeof v.text === "string" && Number.isInteger(v.size)),
        renderTextWindow: (value, body) => {
          const pre = dom.element("pre", "session-files-source file-window-source", value.text || "");
          body.replaceChildren(pre);
          return noop;
        },
        virtualSource: (body, text) => {
          const pre = dom.element("pre", "session-files-source", text || "");
          body.replaceChildren(pre);
          return noop;
        },
        validResource: () => false,
        mountFileMedia: () => noop,
        validFormat: () => false,
        formatNav: noop,
        mountPicture: () => noop,
        renderArchive: noop,
        renderUnavailableFile: noop,
      },
      channels: {
        requestRemote: async (path, options, consume) => {
          const resp = await request(path, options);
          return consume ? consume(resp) : resp;
        },
      },
      markdown: {
        bindLocalFileReferences: noop,
        markdown: text => String(text || ""),
      },
      button: {
        createButton: ({ label = "", onClick = null, className = "" } = {}) => {
          const btn = dom.element("button", className, label);
          if (onClick) btn.addEventListener("click", onClick);
          return btn;
        },
      },
      input: {
        createSearchInput: ({ placeholder = "" } = {}) => {
          const wrap = dom.element("div", "ui-search-wrap");
          const input = dom.element("input", "session-tools-file-search");
          input.placeholder = placeholder;
          const clearButton = dom.element("button", "ui-input-search-clear");
          wrap.append(input, clearButton);
          return { wrap, input, clearButton, sync: noop, dispose: noop };
        },
      },
      icons: { icon: name => dom.element("span", "ui-icon", name) },
      mobileScreen: {
        enterMobileScreen: screen => {
          if (screen) {
            screen.hidden = false;
            screen.inert = false;
          }
        },
        exitMobileScreen: screen => {
          if (screen) {
            screen.hidden = true;
            screen.inert = true;
          }
          return { active: false, cancel: noop };
        },
        stripRelatedReturnToParent: s => s || {},
      },
    },
    globals,
  );

  const [filesMod, htmlPreviewMod] = await Promise.all([loader.importModule("session-files.js"), loader.importModule("session-tools/html-preview.js")]);

  const filesCtrl = filesMod.mountSessionFiles({
    workspace,
    trigger,
    getContext: () => ({ ...currentContext }),
    request: async (path, options, consume) => {
      const resp = await request(path, options);
      return consume ? consume(resp) : resp;
    },
  });
  registerCleanup(() => filesCtrl.dispose());

  return {
    dom,
    workspace,
    filesCtrl,
    htmlPreviewMod,
    setContext(patch) {
      currentContext = { ...currentContext, ...patch };
    },
  };
}

function findButtonByLabel(root, label) {
  return root.querySelectorAll("button").find(btn => btn.textContent.trim() === label) || null;
}

const VALID_HEX_40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

test("HTML 扩展名与隔离预览地址校验严格拦截非法主机和协议", async () => {
  const { isHtmlFilePath, isValidHtmlPreviewUrl } = await import("../assets/harness/session-tools/html-preview.js");

  for (const ok of ["index.html", "temp/DEMO.HTM", "docs/report.xhtml", "a/b/c.HTML"]) {
    assert.equal(isHtmlFilePath(ok), true, `应识别为 HTML: ${ok}`);
  }
  for (const no of ["README.md", "app.js", "index.html.bak", "html", ""]) {
    assert.equal(isHtmlFilePath(no), false, `不应识别为 HTML: ${no}`);
  }

  assert.equal(isValidHtmlPreviewUrl(`http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/lease-1/temp/demo.html`), true);
  for (const bad of [
    "",
    `https://elves-preview-${VALID_HEX_40}.localhost:45223/preview/lease-1/index.html`,
    "http://127.0.0.1:45223/preview/lease-1/index.html",
    `http://elves-preview-${VALID_HEX_40}.localhost/preview/lease-1/index.html`,
    `http://elves-preview-${VALID_HEX_40}.evil.localhost:45223/preview/lease-1/index.html`,
    "http://elves-preview-short.localhost:45223/preview/lease-1/index.html",
    `http://elves-preview-${VALID_HEX_40}.localhost:45223/api/session`,
    "javascript:alert(1)",
  ]) {
    assert.equal(isValidHtmlPreviewUrl(bad), false, `必须拒绝非法预览地址: ${bad}`);
  }
});

test("本机桌面端 HTML 默认跨源沙箱预览，支持源码切换、行号临时源码、刷新、浏览器打开及租约撤销", async () => {
  const calls = [];
  let leaseSeq = 0;
  const h = await mountHtmlSessionFiles({
    workspaceHtmlPreview: true,
    request: async (path, options = {}) => {
      const method = options.method || "GET";
      const body = typeof options.body === "string" ? JSON.parse(options.body) : null;
      calls.push({ method, path, body });
      if (path === "/api/workspace/preview" || path === "/api/workspace/file") {
        return utf8JsonResponse({
          ok: true,
          kind: "text",
          root: "E:/repo",
          path: body.path,
          revision: "a".repeat(64),
          size: 48,
          truncated: false,
          outsideWorkspace: body.path.startsWith("E:/outside/"),
          text: "<!doctype html><p>hello</p>\n<p>line2</p>",
        });
      }
      if (path === "/api/workspace/html-preview-session" && method === "POST") {
        leaseSeq += 1;
        const leaseId = `lease-${leaseSeq}`;
        return utf8JsonResponse({
          ok: true,
          leaseId,
          origin: `http://elves-preview-${VALID_HEX_40}.localhost:45223`,
          url: `http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/${leaseId}/${encodeURIComponent(body.path)}`,
          path: body.path,
          outsideWorkspace: body.path.startsWith("E:/outside/"),
        });
      }
      if (path.startsWith("/api/workspace/html-preview-session/") && method === "DELETE") {
        return utf8JsonResponse({ ok: true, removed: true });
      }
      if (path === "/api/workspace/open-browser" && method === "POST") {
        return utf8JsonResponse({ ok: true });
      }
      throw new Error(`unexpected request: ${method} ${path}`);
    },
  });

  // 1) 无行号打开工作区内 HTML：默认进入隔离沙箱 iframe 预览，工具栏含 刷新 / 浏览器打开 / 源码。
  await h.filesCtrl.openFile("temp/demo.html");
  await nextTick();
  const frame = h.workspace.querySelector("iframe.session-files-html-frame");
  assert.ok(frame, "本机桌面端打开 HTML 应默认挂载 iframe");
  assert.equal(frame.getAttribute("sandbox"), "allow-scripts allow-same-origin allow-forms");
  assert.equal(frame.getAttribute("referrerpolicy"), "no-referrer");
  assert.match(frame.src, new RegExp(`^http://elves-preview-${VALID_HEX_40}\\.localhost:45223/preview/lease-1/`));
  const detailBody = h.workspace.querySelector(".session-files-content");
  assert.equal(detailBody.classList.contains("session-files-html-content"), true);

  const refreshBtn = findButtonByLabel(h.workspace, "刷新");
  const openBrowserBtn = findButtonByLabel(h.workspace, "浏览器打开");
  const sourceBtn = findButtonByLabel(h.workspace, "源码");
  assert.equal(refreshBtn.hidden, false);
  assert.equal(openBrowserBtn.hidden, false);
  assert.equal(sourceBtn.hidden, false);

  // 2) 主题切换与 Markdown 就绪事件不得导致正在展示的 HTML iframe 卸载或重新签发租约。
  const leaseCallsBeforeTheme = calls.filter(item => item.method === "POST" && item.path === "/api/workspace/html-preview-session").length;
  h.dom.window.dispatchEvent({ type: "elves-theme-change" });
  h.dom.window.dispatchEvent({ type: "elves-markdown-ready" });
  await nextTick();
  assert.equal(h.workspace.querySelector("iframe.session-files-html-frame"), frame, "主题或 Markdown 事件不得重建 HTML iframe");
  assert.equal(calls.filter(item => item.method === "POST" && item.path === "/api/workspace/html-preview-session").length, leaseCallsBeforeTheme);

  // 3) 点击「刷新」重新签发租约、撤销旧租约并追加 ?reload=1。
  refreshBtn.click();
  await nextTick();
  await nextTick();
  const refreshedFrame = h.workspace.querySelector("iframe.session-files-html-frame");
  assert.ok(refreshedFrame);
  assert.match(refreshedFrame.src, /\/preview\/lease-2\/.*\?reload=1$/);
  assert.ok(
    calls.some(item => item.method === "DELETE" && item.path === "/api/workspace/html-preview-session/lease-1"),
    "刷新换发新租约后必须撤销旧租约",
  );

  // 3) 点击「浏览器打开」调用既有系统浏览器接口。
  openBrowserBtn.click();
  await nextTick();
  assert.ok(calls.some(item => item.method === "POST" && item.path === "/api/workspace/open-browser" && item.body?.path === "temp/demo.html"));

  // 4) 点击「源码」立即销毁 iframe 并撤销租约，切回「预览」重新签发。
  sourceBtn.click();
  await nextTick();
  assert.equal(h.workspace.querySelector("iframe.session-files-html-frame"), null, "切回源码必须销毁 iframe");
  assert.equal(refreshedFrame.src, "about:blank");
  assert.equal(refreshBtn.hidden, true);
  assert.equal(openBrowserBtn.hidden, false, "HTML 源码态仍保留浏览器打开入口");
  assert.equal(sourceBtn.textContent.trim(), "预览");
  assert.ok(
    calls.some(item => item.method === "DELETE" && item.path === "/api/workspace/html-preview-session/lease-2"),
    "切回源码必须撤销后端租约",
  );

  // 切回预览恢复默认预览偏好，随后测试带行号跳转不污染偏好。
  sourceBtn.click();
  await nextTick();
  assert.ok(h.workspace.querySelector("iframe.session-files-html-frame"));

  await h.filesCtrl.openFile("temp/demo.html", 2);
  await nextTick();
  assert.equal(h.workspace.querySelector("iframe.session-files-html-frame"), null, "带行号打开 HTML 应临时显示源码");
  assert.equal(sourceBtn.textContent.trim(), "预览");

  await h.filesCtrl.openFile("temp/other.htm");
  await nextTick();
  assert.ok(h.workspace.querySelector("iframe.session-files-html-frame"), "行号临时源码不得污染后续无行号 HTML 的默认预览");

  // 5) 工作区外 HTML 使用完整路径发给租约与浏览器打开接口，避免退化为相对文件名。
  await h.filesCtrl.openFile("E:/outside/standalone.html");
  await nextTick();
  const outsideLeaseCall = calls.filter(item => item.method === "POST" && item.path === "/api/workspace/html-preview-session").at(-1);
  assert.equal(outsideLeaseCall.body.path, "E:/outside/standalone.html");

  // 6) 切换授权（deviceId 变化）时必须立即销毁 iframe 并撤销当前 HTML 预览租约。
  const beforeAuthSwitchDeletes = calls.filter(item => item.method === "DELETE" && item.path.startsWith("/api/workspace/html-preview-session/")).length;
  h.setContext({ deviceId: "dev-desktop-2" });
  h.filesCtrl.updateContext();
  await nextTick();
  assert.equal(h.workspace.querySelector("iframe.session-files-html-frame"), null, "切换授权必须立即销毁 iframe");
  const afterAuthSwitchDeletes = calls.filter(item => item.method === "DELETE" && item.path.startsWith("/api/workspace/html-preview-session/")).length;
  assert.ok(afterAuthSwitchDeletes > beforeAuthSwitchDeletes, "切换授权必须立即撤销后端租约");
});

test("非桌面端打开 HTML 保持源码模式且绝不请求 HTML 预览租约接口", async () => {
  const calls = [];
  const h = await mountHtmlSessionFiles({
    workspaceHtmlPreview: false,
    request: async (path, options = {}) => {
      calls.push({ method: options.method || "GET", path });
      if (path === "/api/workspace/preview" || path === "/api/workspace/file") {
        return utf8JsonResponse({
          ok: true,
          kind: "text",
          root: "E:/repo",
          path: "temp/demo.html",
          revision: "b".repeat(64),
          size: 32,
          truncated: false,
          text: "<h1>remote</h1>",
        });
      }
      throw new Error(`remote mode must not call ${path}`);
    },
  });

  await h.filesCtrl.openFile("temp/demo.html");
  await nextTick();
  assert.equal(h.workspace.querySelector("iframe.session-files-html-frame"), null);
  assert.equal(
    calls.some(item => item.path.includes("html-preview-session")),
    false,
  );
  assert.equal(findButtonByLabel(h.workspace, "刷新").hidden, true);
  assert.equal(findButtonByLabel(h.workspace, "浏览器打开").hidden, true);
  assert.equal(h.workspace.querySelector('button[aria-label="切换源码和预览"]').hidden, true);
});

test("超过 4 MiB 的大 HTML 降级为分块源码并展示引导提示与浏览器打开按钮", async () => {
  const calls = [];
  const h = await mountHtmlSessionFiles({
    workspaceHtmlPreview: true,
    request: async (path, options = {}) => {
      calls.push({ method: options.method || "GET", path });
      if (path === "/api/workspace/preview" || path === "/api/workspace/file") {
        return utf8JsonResponse({
          ok: true,
          kind: "textWindow",
          root: "E:/repo",
          path: "temp/huge.html",
          revision: "c".repeat(64),
          fileVersion: "1".repeat(64),
          size: 5 * 1024 * 1024,
          start: 0,
          end: 1024,
          first: 0,
          truncated: true,
          text: "<!doctype html>\n<div>huge</div>",
        });
      }
      throw new Error(`unexpected request: ${path}`);
    },
  });

  await h.filesCtrl.openFile("temp/huge.html");
  await nextTick();
  assert.equal(h.workspace.querySelector("iframe.session-files-html-frame"), null);
  assert.equal(
    calls.some(item => item.path.includes("html-preview-session")),
    false,
  );
  assert.equal(findButtonByLabel(h.workspace, "浏览器打开").hidden, false);
  assert.equal(findButtonByLabel(h.workspace, "刷新").hidden, true);
  const status = h.workspace.querySelector(".session-tools-status");
  assert.match(status.textContent, /4 MiB/);
  assert.match(status.textContent, /浏览器打开/);
});

test("HTML 预览租约签发失败时显示错误降级操作，支持重试恢复或切换查看源码", async () => {
  let shouldFail = true;
  const h = await mountHtmlSessionFiles({
    workspaceHtmlPreview: true,
    request: async (path, options = {}) => {
      const method = options.method || "GET";
      if (path === "/api/workspace/preview" || path === "/api/workspace/file") {
        return utf8JsonResponse({
          ok: true,
          kind: "text",
          root: "E:/repo",
          path: "temp/demo.html",
          revision: "d".repeat(64),
          size: 32,
          truncated: false,
          text: "<p>source fallback</p>",
        });
      }
      if (path === "/api/workspace/html-preview-session" && method === "POST") {
        if (shouldFail) {
          return utf8JsonResponse({ ok: false, message: "不允许在 HTML 预览中访问该路径" }, 403);
        }
        return utf8JsonResponse({
          ok: true,
          leaseId: "lease-recovered",
          origin: `http://elves-preview-${VALID_HEX_40}.localhost:45223`,
          url: `http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/lease-recovered/temp/demo.html`,
        });
      }
      return utf8JsonResponse({ ok: true });
    },
  });

  await h.filesCtrl.openFile("temp/demo.html");
  await nextTick();
  await nextTick();
  await nextTick();
  const errorBox = h.workspace.querySelector(".session-files-html-error");
  assert.ok(errorBox, "签发失败应展示错误降级面板");
  assert.match(errorBox.textContent, /不允许在 HTML 预览中访问该路径/);
  const retryBtn = findButtonByLabel(errorBox, "重试");
  const viewSourceBtn = findButtonByLabel(errorBox, "查看源码");
  const openBrowserBtn = findButtonByLabel(errorBox, "浏览器打开");
  assert.ok(retryBtn && viewSourceBtn && openBrowserBtn);

  // 重试成功恢复 iframe。
  shouldFail = false;
  retryBtn.click();
  await nextTick();
  await nextTick();
  assert.ok(h.workspace.querySelector("iframe.session-files-html-frame"), "点击重试后应恢复 iframe 预览");

  // 再次失败后点击「查看源码」切回源码视图。
  shouldFail = true;
  findButtonByLabel(h.workspace, "刷新").click();
  await nextTick();
  await nextTick();
  const secondError = h.workspace.querySelector(".session-files-html-error");
  assert.ok(secondError);
  findButtonByLabel(secondError, "查看源码").click();
  await nextTick();
  assert.equal(h.workspace.querySelector(".session-files-html-error"), null);
  assert.match(h.workspace.querySelector(".session-files-content").textContent, /source fallback/);
});

test("跨标签 LRU 最多保活 3 个活跃 HTML iframe，切回被淘汰标签自动重建，释放与授权切换立即撤销租约", async () => {
  const dom = createHtmlPreviewDomEnv();
  const revoked = [];
  const keepaliveRevoked = [];
  let seq = 0;

  const loader = loadFixture(
    ["attachments", "fileIcons", "popup"],
    {
      filePreview: {
        validFileWindow: v => Boolean(v && typeof v.text === "string" && Number.isInteger(v.size)),
        renderTextWindow: (value, body) => {
          const pre = dom.element("pre", "session-files-source file-window-source", value.text || "");
          body.replaceChildren(pre);
          return noop;
        },
        virtualSource: (body, text) => {
          const pre = dom.element("pre", "session-files-source", text || "");
          body.replaceChildren(pre);
          return noop;
        },
        validResource: () => false,
        mountFileMedia: () => noop,
        validFormat: () => false,
        formatNav: noop,
        mountPicture: () => noop,
        renderArchive: noop,
        renderUnavailableFile: noop,
      },
      button: {
        createButton: ({ label = "", onClick = null, className = "" } = {}) => {
          const btn = dom.element("button", "", label);
          if (onClick) btn.addEventListener("click", onClick);
          return btn;
        },
      },
    },
    {
      document: dom.document,
      window: dom.window,
      Element: PreviewElement,
      fetch: async (url, init = {}) => {
        if (init.method === "DELETE" && init.keepalive) keepaliveRevoked.push(url);
        return utf8JsonResponse({ ok: true });
      },
    },
  );
  const { HTML_PREVIEW_MAX_LIVE_IFRAMES, mountHtmlPreview } = await loader.importModule("session-tools/html-preview.js");
  assert.equal(HTML_PREVIEW_MAX_LIVE_IFRAMES, 3);

  const request = async (path, options = {}, consume) => {
    const method = options.method || "GET";
    if (path === "/api/workspace/html-preview-session" && method === "POST") {
      seq += 1;
      const body = JSON.parse(options.body);
      const leaseId = `lru-lease-${seq}`;
      const resp = utf8JsonResponse({
        ok: true,
        leaseId,
        origin: `http://elves-preview-${VALID_HEX_40}.localhost:45223`,
        url: `http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/${leaseId}/${body.path}`,
      });
      return consume ? consume(resp) : resp;
    }
    if (path.startsWith("/api/workspace/html-preview-session/") && method === "DELETE") {
      revoked.push(path);
      const resp = utf8JsonResponse({ ok: true, removed: true });
      return consume ? consume(resp) : resp;
    }
    throw new Error(`unexpected ${method} ${path}`);
  };

  const tabs = [];
  for (let i = 1; i <= 4; i += 1) {
    const body = dom.element("div", "session-files-content");
    dom.document.body.append(body);
    if (tabs.length > 0) tabs.at(-1).handle.setVisible(false);
    const handle = mountHtmlPreview({
      body,
      request,
      target: { threadId: `thread-${i}` },
      path: `temp/page-${i}.html`,
      initialVisible: true,
    });
    registerCleanup(() => handle());
    tabs.push({ body, handle });
    await nextTick();
  }

  // 挂载 4 个后：仅保留最近 3 个活跃 iframe，最老的 tabs[0] 被淘汰为挂起占位。
  assert.equal(tabs[0].body.querySelector("iframe"), null, "超出上限 3 后最老隐藏标签 iframe 应被回收");
  assert.match(tabs[0].body.textContent, /挂起/);
  assert.ok(tabs[1].body.querySelector("iframe"));
  assert.ok(tabs[2].body.querySelector("iframe"));
  assert.ok(tabs[3].body.querySelector("iframe"));

  // 切回 tabs[0]：自动重建 iframe，并淘汰次老的隐藏标签 tabs[1]。
  tabs[3].handle.setVisible(false);
  tabs[0].handle.setVisible(true);
  assert.ok(tabs[0].body.querySelector("iframe"), "切回被淘汰标签后应自动重建 iframe");
  assert.equal(tabs[1].body.querySelector("iframe"), null, "重建后应淘汰下一个最老隐藏标签保持上限 3");
  assert.ok(tabs[2].body.querySelector("iframe"));
  assert.ok(tabs[3].body.querySelector("iframe"));

  // 模拟 pagehide 卸载：触发 keepalive DELETE。
  dom.window.dispatchEvent({ type: "pagehide" });
  assert.equal(keepaliveRevoked.length, 4, "pagehide 应为全部活跃预览触发 keepalive 租约撤销");

  // 单独挂载一个新标签并在 dispose 时立即销毁 iframe 与撤销租约。
  const extraBody = dom.element("div", "session-files-content");
  dom.document.body.append(extraBody);
  const extraHandle = mountHtmlPreview({
    body: extraBody,
    request,
    target: { threadId: "thread-extra" },
    path: "temp/extra.html",
  });
  await nextTick();
  const extraFrame = extraBody.querySelector("iframe");
  assert.ok(extraFrame);
  extraHandle();
  assert.equal(extraFrame.src, "about:blank");
  assert.equal(extraBody.querySelector("iframe"), null);
  assert.ok(revoked.includes("/api/workspace/html-preview-session/lru-lease-5"));
});

test("真实无头 Chromium 验证本机隔离源跨目录资源、独立存储及 Cookie/父窗口/API/导航沙箱边界", async t => {
  const exe = await findHeadlessBrowserExecutable();
  if (!exe) {
    t.skip("当前环境未检测到可用无头浏览器");
    return;
  }

  const leaseId = "lease-chromium-e2e";
  const serverLog = { previewCookies: [], mainApiHits: 0 };
  const server = http.createServer((req, res) => {
    const host = String(req.headers.host || "").toLowerCase();
    const port = server.address().port;
    const previewHost = `elves-preview-${VALID_HEX_40}.localhost:${port}`;
    const url = new URL(req.url || "/", `http://${host || `127.0.0.1:${port}`}`);

    if (host === previewHost) {
      serverLog.previewCookies.push(req.headers.cookie || "");
      if (!url.pathname.startsWith("/preview/")) {
        res.writeHead(403, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        res.end(JSON.stringify({ ok: false, error: "隔离预览来源不允许访问工作区接口或页面" }));
        return;
      }
      const previewHeaders = contentType => ({
        "Content-Type": contentType,
        "Content-Disposition": "inline",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Content-Security-Policy": [
          "sandbox allow-scripts allow-same-origin allow-forms",
          "default-src 'self' data: blob:",
          "style-src 'self' 'unsafe-inline' https: data:",
          "script-src 'self' 'unsafe-inline' 'unsafe-eval' https:",
          "img-src 'self' https: data: blob:",
          "font-src 'self' https: data: blob:",
          "media-src 'self' https: data: blob:",
          "connect-src 'self'",
          "frame-src 'none'",
          "object-src 'none'",
          "worker-src 'none'",
          "base-uri 'none'",
          `frame-ancestors http://127.0.0.1:${port}`,
          "form-action 'none'",
        ].join("; "),
      });
      if (url.pathname === `/preview/${leaseId}/temp/demo.html`) {
        res.writeHead(200, previewHeaders("text/html; charset=utf-8"));
        res.end(
          `<!doctype html><html><head><link rel="stylesheet" href="../assets/theme.css"></head><body><script type="module" src="../assets/app.mjs"></script></body></html>`,
        );
        return;
      }
      if (url.pathname === `/preview/${leaseId}/assets/theme.css`) {
        res.writeHead(200, previewHeaders("text/css; charset=utf-8"));
        res.end("body { background-color: rgb(18, 52, 86); }");
        return;
      }
      if (url.pathname === `/preview/${leaseId}/assets/data.json`) {
        res.writeHead(200, previewHeaders("application/json; charset=utf-8"));
        res.end(JSON.stringify({ ok: true, count: 42 }));
        return;
      }
      if (url.pathname === `/preview/${leaseId}/assets/app.mjs`) {
        res.writeHead(200, previewHeaders("application/javascript; charset=utf-8"));
        res.end(`
          (async () => {
            const report = {
              origin: location.origin,
              cssBg: getComputedStyle(document.body).backgroundColor,
              cookie: document.cookie,
              localStorageOk: false,
              relativeFetchOk: false,
              relativeFetchCount: null,
              parentBlocked: false,
              mainApiBlocked: false,
              previewApiStatus: null,
              alertNonBlocking: false,
              topNavBlocked: false,
            };
            try {
              localStorage.setItem("elves_preview_k", "v1");
              report.localStorageOk = localStorage.getItem("elves_preview_k") === "v1";
            } catch {}
            try {
              const r = await fetch("../assets/data.json");
              const j = await r.json();
              report.relativeFetchOk = r.ok && j.ok === true;
              report.relativeFetchCount = j.count;
            } catch {}
            try { void window.parent.document.title; } catch { report.parentBlocked = true; }
            try { await fetch("http://127.0.0.1:${port}/api/session", { credentials: "include" }); } catch { report.mainApiBlocked = true; }
            try { report.previewApiStatus = (await fetch("/api/session")).status; } catch { report.previewApiStatus = -1; }
            try { alert("blocked"); report.alertNonBlocking = true; } catch { report.alertNonBlocking = true; }
            try { window.top.location.href = "http://127.0.0.1:${port}/hijacked"; } catch { report.topNavBlocked = true; }
            window.parent.postMessage({ type: "preview-e2e-report", report }, "http://127.0.0.1:${port}");
          })();
        `);
        return;
      }
      res.writeHead(404);
      res.end("not found");
      return;
    }

    if (url.pathname === "/api/session") {
      serverLog.mainApiHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self'; frame-ancestors 'none'; frame-src 'self' http://*.localhost:${port}`,
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Set-Cookie": "elves_desktop=super-secret-desktop-cookie; Path=/; HttpOnly; SameSite=Strict",
    });
    res.end(`<!doctype html><html><body>
      <script>
        window.__report = null;
        window.addEventListener("message", ev => {
          if (ev.data?.type === "preview-e2e-report") window.__report = { origin: ev.origin, ...ev.data.report, mainHref: location.href };
        });
      </script>
      <iframe sandbox="allow-scripts allow-same-origin allow-forms" referrerpolicy="no-referrer"
        src="http://${previewHost}/preview/${leaseId}/temp/demo.html"></iframe>
    </body></html>`);
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const browser = await launchHeadlessBrowserProcess({ executablePath: exe, prefix: "elves-html-preview-e2e-" });
  let cdp = null;
  try {
    cdp = new CdpClient(browser.pageWsUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });

    let report = null;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const res = await cdp.send("Runtime.evaluate", { expression: "window.__report", returnByValue: true });
      if (res?.result?.value) {
        report = res.result.value;
        break;
      }
      await new Promise(r => setTimeout(r, 80));
    }

    assert.ok(report, "隔离源 iframe 未在超时内完成渲染并上报实测结果");
    assert.equal(report.origin, `http://elves-preview-${VALID_HEX_40}.localhost:${port}`);
    assert.equal(report.cssBg, "rgb(18, 52, 86)");
    assert.equal(report.relativeFetchOk, true);
    assert.equal(report.relativeFetchCount, 42);
    assert.equal(report.localStorageOk, true);
    assert.equal(report.cookie, "");
    assert.ok(serverLog.previewCookies.every(cookie => cookie === ""));
    assert.equal(report.parentBlocked, true);
    assert.equal(report.mainApiBlocked, true);
    assert.equal(serverLog.mainApiHits, 0);
    assert.equal(report.previewApiStatus, 403);
    assert.equal(report.alertNonBlocking, true);
    assert.equal(report.topNavBlocked, true);
    assert.equal(report.mainHref, `http://127.0.0.1:${port}/`);
  } finally {
    try {
      cdp?.close();
    } catch {}
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});
