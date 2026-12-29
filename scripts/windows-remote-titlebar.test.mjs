import "./harness-test-safety.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { withWebScript as withWebScriptAtRoot } from "./fixtures/logic-parity-test-helpers.mjs";
import { extractBalancedBraceBlock, stripRustComments } from "./harness-ast.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const base = new URL("../apps/elves/", import.meta.url);
const WEB_ROOT = resolve(import.meta.dirname, "../apps/elves/web");

function createDeferredTauriHost(extra = {}) {
  const requests = [];
  const completions = [];
  const host = {
    __TAURI__: {
      core: {
        invoke: (command, payload) => {
          requests.push({ command, payload });
          return new Promise(resolve => completions.push(resolve));
        },
      },
    },
    ...extra,
  };
  host.top = host;
  return { host, requests, completions };
}

const withWebScript = (relPath, globals, fn) => withWebScriptAtRoot(WEB_ROOT, relPath, globals, fn);

function sliceRsFnBody(src, sigRe, label) {
  const clean = stripRustComments(src);
  const masked = stripRustComments(src, { maskLiterals: true });
  const m = sigRe.exec(masked);
  assert.ok(m, `未找到 Rust 函数签名：${label}`);
  const open = masked.indexOf("{", m.index + m[0].length - 1);
  assert.ok(open >= 0, `未找到函数起始大括号：${label}`);
  const block = extractBalancedBraceBlock(clean, masked, open);
  assert.ok(block, `Rust 函数大括号未闭合：${label}`);
  return block.body;
}

test("独立窗口复用主 WebView2 环境且不重复清理共享 profile，且主窗口等原生缓存防 SW 初始化完成后再加载工作区", async () => {
  // 词法去除 Rust 注释，并按大括号配对切出函数体，避免 indexOf 漏检或换行/局部命名微调误报
  const desktopClean = stripRustComments(await readFile(new URL("src-tauri/src/desktop.rs", base), "utf8"));
  const nativeCacheClean = stripRustComments(await readFile(new URL("src-tauri/src/native_cache.rs", base), "utf8"));
  const resourceCacheClean = stripRustComments(await readFile(new URL("src-tauri/src/resource_cache.rs", base), "utf8"));
  assert.match(desktopClean, /\.with_environment\s*\(/, "独立窗口必须复用主 WebView2 环境");
  assert.match(desktopClean, /clear_service_workers\s*\.\s*then\s*\(\s*\|\|\s*[\s\S]*?"sw-cleared-v1"/, "须保留 sw-cleared-v1 清理标记");
  assert.match(
    desktopClean,
    /native_cache::install\s*\([\s\S]*?clear_service_workers[\s\S]*?sw_clear_marker[\s\S]*?cache_ready[\s\S]*?initial_navigation_claimed/,
    "主窗口须将缓存与 SW 清理参数完整传入 native_cache::install",
  );
  assert.match(desktopClean, /cache_ready\s*\.\s*clone\s*\(\s*\)[\s\S]*?wait_for\s*\([\s\S]*?Err\s*\(\s*_\s*\)\s*=>\s*\{[\s\S]*?return\s+Err\s*\(/);
  assert.match(nativeCacheClean, /needs_sw_clear\s*=\s*clear_service_workers[\s\S]*?&&\s*sw_clear_marker/);
  assert.match(nativeCacheClean, /if\s*!needs_sw_clear\s*\{/);
  assert.match(nativeCacheClean, /ClearBrowsingData\s*\(/);
  // 防 SW 脚本（由 resource_cache.rs 抽取共用并由 native_cache.rs 再导出）必须先于 window.top 判断执行，覆盖顶层与全部子 frame。
  const combinedCache = `${resourceCacheClean}\n${nativeCacheClean}`;
  const swDeletePos = combinedCache.indexOf("delete Navigator.prototype.serviceWorker;");
  const topGuardPos = combinedCache.indexOf("if (window.top !== window) return;");
  assert.ok(swDeletePos >= 0 && topGuardPos > swDeletePos, "delete Navigator.prototype.serviceWorker 须先于 window.top !== window 执行");
  // 延迟的启动页导航不得覆盖已离开 about:blank 的页面。
  assert.match(nativeCacheClean, /current\s*\.\s*as_str\s*\(\s*\)\s*==\s*"about:blank"/);
});

test("独立窗口及原生顶栏只在主界面线程创建，异步命令不直接创建 Win32 子窗口", async () => {
  const desktop = await readFile(new URL("src-tauri/src/desktop.rs", base), "utf8");
  const appBar = await readFile(new URL("src-tauri/src/app_bar.rs", base), "utf8");
  const command = sliceRsFnBody(desktop, /async\s+fn\s+client_open_session_window\s*\(/, "client_open_session_window");
  // 工作线程创建顶栏会让主线程调整尺寸时跨线程 SendMessage 永久阻塞（2026-11 实测 Cross-thread 挂起）。
  assert.match(command, /app\s*\.\s*run_on_main_thread\s*\(\s*move\s*\|\|\s*\{[\s\S]*?open_session_window\s*\(/);
  assert.match(command, /receiver\s*\.\s*await/);
  assert.doesNotMatch(command, /\b(?:create_client_window|restore_window)\s*\(/);
  const installBody = sliceRsFnBody(appBar, /pub\s+fn\s+install\s*\(/, "app_bar::install");
  const resizeBody = sliceRsFnBody(appBar, /pub\s+fn\s+resize\s*\(/, "app_bar::resize");
  const installGuard = installBody.indexOf("ensure_ui_thread(");
  const installCreate = installBody.indexOf("CreateWindowExW");
  assert.ok(installGuard >= 0 && installCreate > installGuard, "app_bar::install 必须先调用 ensure_ui_thread 再创建 Win32 子窗口");
  const resizeGuard = resizeBody.indexOf("ensure_ui_thread(");
  const resizeMove = resizeBody.indexOf("MoveWindow");
  assert.ok(resizeGuard >= 0 && resizeMove > resizeGuard, "app_bar::resize 必须先调用 ensure_ui_thread 再移动 Win32 子窗口");
});

test("独立窗口的原生标题跟随页面标题，主窗口保持程序标题且页面不获得窗口命令", async () => {
  const desktop = await readFile(new URL("src-tauri/src/desktop.rs", base), "utf8");
  const build = desktop.slice(desktop.indexOf("fn create_client_window("), desktop.indexOf("let content = window.add_child("));
  // 用户要求任务栏标题与独立窗口内容对应；只监听非主窗口，且不新增任何网页可调用的窗口命令。
  assert.match(
    build,
    /if !main \{[\s\S]*?on_document_title_changed\([\s\S]*?window_title_from_document\(&title\)[\s\S]*?webview\.window\(\)\.set_title\(&title\)/,
  );
  assert.match(build, /let os_window_title = if main \{[\s\S]*?\} else \{\s*TITLE\.to_owned\(\)\s*\};[\s\S]*?\.title\(&os_window_title\)/);
  assert.match(build, /app_bar::install\(&window, TITLE, main\)\?/);
  assert.doesNotMatch(desktop, /fn remote_window_title|fn remote_set_title|fn remote_set_window_title/);
  const capability = await readFile(new URL("src-tauri/capabilities/content-appearance.json", base), "utf8");
  assert.doesNotMatch(capability, /set-title|window-title/);
});

test("会话窗口页面标题同步顶部会话标题，重命名、切换和重建界面后继续有效", async () => {
  const { resolveSessionWindowDocumentTitle } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const fallbackTitle = "Elves · 远程会话";

  // 普通网页或 PC 主页面不是独立会话窗口，不改页面标题。
  assert.equal(resolveSessionWindowDocumentTitle({ isSessionWindow: false, authenticated: true, title: "不应显示", fallbackTitle }), fallbackTitle);

  // 独立会话窗口下：默认占位保留页面原标题，具体会话标题与重命名/切换实时同步，退出登录或无标题时回到原标题。
  assert.equal(
    resolveSessionWindowDocumentTitle({ isSessionWindow: true, authenticated: true, title: "远程会话", fallbackTitle }),
    fallbackTitle,
    "默认标题保留页面原标题",
  );
  assert.equal(resolveSessionWindowDocumentTitle({ isSessionWindow: true, authenticated: true, title: "  修复登录 ", fallbackTitle }), "修复登录 · Elves");
  assert.equal(
    resolveSessionWindowDocumentTitle({ isSessionWindow: true, authenticated: true, title: "重命名后的会话", fallbackTitle }),
    "重命名后的会话 · Elves",
  );
  assert.equal(resolveSessionWindowDocumentTitle({ isSessionWindow: true, authenticated: true, title: "另一会话", fallbackTitle }), "另一会话 · Elves");
  assert.equal(
    resolveSessionWindowDocumentTitle({ isSessionWindow: true, authenticated: false, title: "另一会话", fallbackTitle }),
    fallbackTitle,
    "退出登录时回到页面原标题",
  );
  assert.equal(
    resolveSessionWindowDocumentTitle({ isSessionWindow: true, authenticated: true, title: null, fallbackTitle }),
    fallbackTitle,
    "无会话标题时回到页面原标题",
  );

  // 校验生产根组件 WorkspaceRootApp 已接入 resolveSessionWindowDocumentTitle 同步 document.title，
  // 并通过真实加载 assets/harness/app.js 验证独立会话窗口参数解析与 dataset.sessionWindow 标记行为。
  const rootAppSrc = await readFile(new URL("../apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx", import.meta.url), "utf8");
  assert.match(rootAppSrc, /resolveSessionWindowDocumentTitle\(/);
  assert.match(rootAppSrc, /document\.title\s*=\s*resolveSessionWindowDocumentTitle\(/);
  // 回归（LP-0685）：独立会话窗口必须监听 #thread-title 动态文本变化同步 document.title
  const projectorsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  assert.equal(
    typeof projectorsMod.installSessionWindowTitleObserver,
    "function",
    "LP-0685：workspaceViewProjectors 必须导出 installSessionWindowTitleObserver",
  );

  for (const [search, hash, expectedThread] of [
    ["?sessionWindow=1", "#thread=thread-win-hash-1", "thread-win-hash-1"],
    ["?sessionWindow=1&thread=thread-win-1", "", "thread-win-1"],
  ]) {
    let mountedDeps = null;
    const nativeSetTimeout = globalThis.setTimeout;
    const nativeSetInterval = globalThis.setInterval;
    const scheduledTimers = new Set();
    const trackTimer = id => {
      id?.unref?.();
      scheduledTimers.add(id);
      return id;
    };
    const docEl = { dataset: {}, style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {} } };
    const fakeWindow = {
      location: { search, hash, pathname: "/", origin: "http://127.0.0.1:45223", protocol: "http:" },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      __ELVES_CLIENT__: { open() {} },
    };
    fakeWindow.top = fakeWindow;
    const appChildren = [];
    const createFakeElement = tag => {
      const attrs = new Map();
      const children = [];
      return {
        tagName: String(tag).toUpperCase(),
        className: "",
        type: "",
        textContent: "",
        children,
        setAttribute(name, value) {
          attrs.set(name, String(value));
        },
        getAttribute(name) {
          return attrs.has(name) ? attrs.get(name) : null;
        },
        addEventListener() {},
        removeEventListener() {},
        append(...nodes) {
          children.push(...nodes);
        },
        replaceChildren(...nodes) {
          children.length = 0;
          children.push(...nodes);
        },
      };
    };
    const fakeDocument = {
      documentElement: docEl,
      head: { appendChild() {}, querySelector: () => null },
      body: { classList: { add() {}, remove() {}, toggle() {} } },
      createElement: createFakeElement,
      getElementById: id =>
        id === "app"
          ? {
              replaceChildren(...nodes) {
                appChildren.length = 0;
                appChildren.push(...nodes);
              },
            }
          : null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
    };
    try {
      await withHarnessMocks(
        {
          "app/workspace-islands.js": {
            createProseMirrorPromptEditor: () => null,
            mountWorkspaceRoot: (_root, deps) => {
              mountedDeps = deps;
            },
          },
        },
        async loader => {
          await loader.importModule("app.js");
          await nextTurn();
        },
        {
          globals: {
            window: fakeWindow,
            document: fakeDocument,
            location: fakeWindow.location,
            addEventListener: () => {},
            removeEventListener: () => {},
            matchMedia: fakeWindow.matchMedia,
            localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
            sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
            __ELVES_CLIENT__: fakeWindow.__ELVES_CLIENT__,
            setTimeout: (fn, ms, ...args) => trackTimer(nativeSetTimeout(fn, ms, ...args)),
            setInterval: (fn, ms, ...args) => trackTimer(nativeSetInterval(fn, ms, ...args)),
          },
        },
      );
    } finally {
      for (const id of scheduledTimers) {
        clearTimeout(id);
        clearInterval(id);
      }
    }
    assert.equal(appChildren.length, 0, `app.js 启动独立会话窗口 (${search}${hash}) 不应落入 renderBootError`);
    assert.equal(docEl.dataset.sessionWindow, "true", `独立会话窗口 (${search}${hash}) 启动时必须设置 dataset.sessionWindow=true`);
    assert.equal(mountedDeps?.isSessionWindow, true, `app.js (${search}${hash}) 必须向 WorkspaceRootApp 透传 isSessionWindow=true`);
    assert.equal(mountedDeps?.initialThreadId, expectedThread, `app.js (${search}${hash}) 必须向 WorkspaceRootApp 透传 initialThreadId`);
  }
});

test("外观连续变化合并为最新颜色并串行同步，模式来自实际页面", async () => {
  const frames = [];
  const variables = new Map([
    ["--bg", "#181818"],
    ["--text", "#ededed"],
    ["--line", "#343434"],
  ]);
  const root = { dataset: { theme: "dark" }, addEventListener() {} };
  let changed;
  const { host, requests, completions } = createDeferredTauriHost({ addEventListener() {} });
  await withWebScript(
    "theme-bridge.js",
    {
      window: host,
      document: { readyState: "complete", documentElement: root, addEventListener() {} },
      MutationObserver: class {
        constructor(callback) {
          changed = callback;
        }
        observe() {}
      },
      getComputedStyle: () => ({ getPropertyValue: name => variables.get(name), colorScheme: "light" }),
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      requestAnimationFrame: action => frames.push(action),
    },
    async () => {
      frames.shift()();
      assert.equal(requests.length, 1);
      assert.equal(requests[0].command, "client_titlebar_theme");
      assert.equal(requests[0].payload.theme.dark, true, "页面深色优先于系统浅色偏好");
      assert.deepEqual(Array.from(requests[0].payload.theme.background), [24, 24, 24]);
      variables.set("--bg", "#cde");
      root.dataset.theme = "light";
      changed();
      frames.shift()();
      variables.set("--bg", "#e6f2ff");
      changed();
      frames.shift()();
      assert.equal(requests.length, 1, "旧同步完成前只保留待同步的最新颜色");
      completions.shift()();
      await nextTurn();
      assert.equal(requests.length, 2);
      assert.deepEqual(Array.from(requests[1].payload.theme.background), [230, 242, 255]);
      assert.equal(requests[1].payload.theme.dark, false);
      completions.shift()();
      await nextTurn();
      changed();
      frames.shift()();
      assert.equal(requests.length, 2, "相同颜色不重复发起本机命令");
    },
  );
});

test("原生顶栏不授予网页窗口控制权限，项目跳转仅接收原生已选项目", async () => {
  const capability = async file => JSON.parse(await readFile(new URL(`src-tauri/capabilities/${file}.json`, base), "utf8"));
  const [appearance, connection, about, macDrag, configuration, debugConfiguration] = await Promise.all([
    capability("content-appearance"),
    capability("connection-page"),
    capability("about-page"),
    capability("macos-window-drag"),
    readFile(new URL("src-tauri/tauri.conf.json", base), "utf8").then(JSON.parse),
    readFile(new URL("src-tauri/tauri.debug.conf.json", base), "utf8").then(JSON.parse),
  ]);
  assert.deepEqual(appearance.webviews, ["elves-content", "elves-content-session-*"]);
  assert.deepEqual(appearance.permissions, [
    "remote-appearance",
    "remote-resource-cache",
    "remote-session-window",
    "remote-taskbar-badge",
    "remote-local-inputs",
    "remote-project-navigation",
    "remote-desktop-authentication",
    "remote-desktop-updates",
  ]);
  assert.ok(appearance.remote.urls.every(url => /^https?:/.test(url)));
  assert.equal(connection.local, true);
  assert.equal(connection.remote, undefined);
  assert.deepEqual(connection.webviews, ["elves-content"]);
  assert.deepEqual(connection.permissions, ["remote-connection"]);
  assert.equal(about.local, true);
  assert.equal(about.remote, undefined);
  assert.deepEqual(about.webviews, ["elves-about"]);
  assert.deepEqual(about.permissions, ["about-close"]);
  // macOS Overlay 标题栏窗口拖拽与双击最大化权限必须严格隔离在 platforms=["macOS"]，不得泄漏到 Windows。
  assert.deepEqual(macDrag.platforms, ["macOS"]);
  assert.equal(macDrag.local, true);
  assert.deepEqual(macDrag.remote, { urls: ["http://127.0.0.1:*/*"] });
  assert.deepEqual(macDrag.webviews, ["elves-content", "elves-content-session-*"]);
  assert.deepEqual(macDrag.permissions, [
    "core:window:allow-start-dragging",
    "core:window:allow-internal-toggle-maximize",
    "core:window:allow-toggle-maximize",
  ]);
  assert.deepEqual(configuration.app.security.capabilities, ["connection-page", "content-appearance", "about-page", "macos-window-drag"]);
  // Debug 并存版须与正式版保持版本、安全能力与 CSP 一致，仅隔离 identifier、productName 与图标。
  assert.equal(debugConfiguration.version, configuration.version);
  assert.equal(debugConfiguration.identifier, "com.elves.app.debug");
  assert.equal(debugConfiguration.productName, "Elves Debug");
  assert.deepEqual(debugConfiguration.app.security, configuration.app.security);
  for (const value of [appearance, connection, about]) {
    assert.ok(value.permissions.every(permission => !permission.startsWith("core:window:")));
  }
  const desktop = await readFile(new URL("src-tauri/src/desktop.rs", base), "utf8");
  const command = desktop.slice(desktop.indexOf("fn client_project_navigation("), desktop.indexOf("struct SessionWindow"));
  assert.match(command, /webview\.label\(\) != CONTENT_LABEL/);
  assert.match(command, /webview\.window\(\)\.label\(\) != WINDOW_LABEL/);
  assert.match(command, /allows_service_url/);
  assert.doesNotMatch(command, /choose_project_folder|add_local_folder|service_admin_request/);
});

test("会话标题栏与各顶栏仅在 macOS Overlay 桌面端标记 data-tauri-drag-region", async () => {
  const files = [
    "apps/elves-workspace/src/workspace/WorkspaceApp.tsx",
    "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx",
    "apps/elves-workspace/src/workspace/reader/ReaderTabBar.tsx",
    "apps/elves-workspace/src/pages/remote-access/RemoteAccessPage.tsx",
    "apps/elves-workspace/src/pages/settings/shared/SettingsNavSidebar.tsx",
  ];
  for (const relPath of files) {
    const source = await readFile(new URL(`../${relPath}`, import.meta.url), "utf8");
    const lines = source.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line.includes('data-tauri-drag-region=""')) continue;
      // 仅允许 macOS 专属条件分支（macos-stage-drag-region）保留静态空串，其余顶栏/标题必须受 macDragRegion 控制。
      const windowText = lines.slice(Math.max(0, index - 5), index + 1).join("\n");
      assert.match(windowText, /data-slot="macos-stage-drag-region"/, `${relPath}:${index + 1} 不得无条件写入静态 data-tauri-drag-region=""`);
    }
  }
  const workspaceApp = await readFile(new URL("../apps/elves-workspace/src/workspace/WorkspaceApp.tsx", import.meta.url), "utf8");
  assert.match(workspaceApp, /const isMacDesktop = navigation\.platform === "desktop" && navigation\.osPlatform === "macos";/);
  assert.match(workspaceApp, /const macDragRegion = isMacDesktop \? "" : undefined;/);
  const headerSlice = workspaceApp.slice(
    workspaceApp.indexOf('data-slot="workspace-conversation-header"'),
    workspaceApp.indexOf('data-slot="workspace-header-right"'),
  );
  assert.doesNotMatch(headerSlice, /data-tauri-drag-region=""/);
  assert.ok((headerSlice.match(/data-tauri-drag-region=\{macDragRegion\}/g) || []).length >= 6);
});

async function withSimulatedBridge(fn) {
  const frames = [],
    requests = [],
    rootEvents = new Map(),
    documentEvents = new Map();
  const variables = new Map([
    ["--bg", "#181818"],
    ["--text", "#ededed"],
    ["--line", "#343434"],
  ]);
  const root = {
    dataset: { theme: "dark" },
    addEventListener: (name, handler) => rootEvents.set(name, handler),
  };
  const document = {
    readyState: "complete",
    documentElement: root,
    visibilityState: "visible",
    addEventListener: (name, handler) => documentEvents.set(name, handler),
  };
  let changed;
  const host = {
    __TAURI__: { core: { invoke: async (command, payload) => requests.push({ command, payload }) } },
    addEventListener() {},
  };
  host.top = host;
  return withWebScript(
    "theme-bridge.js",
    {
      window: host,
      document,
      MutationObserver: class {
        constructor(callback) {
          changed = callback;
        }
        observe() {}
      },
      getComputedStyle: () => ({ getPropertyValue: name => variables.get(name), colorScheme: "dark" }),
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      requestAnimationFrame: callback => frames.push(callback),
    },
    () =>
      fn({
        frames,
        requests,
        variables,
        document,
        documentEvents,
        changed: () => changed(),
        event: (name, propertyName = "--bg", target = root) => rootEvents.get(name)({ target, propertyName }),
        async step() {
          assert.ok(frames.length, "应有待执行的颜色采样帧");
          frames.shift()();
          await nextTurn();
        },
      }),
  );
}

test("原生顶栏逐帧接收 CSS 渐变的当前颜色，结束时补齐最后一帧并停止采样", async () => {
  await withSimulatedBridge(async page => {
    await page.step();
    page.event("transitionrun");
    page.variables.set("--bg", "rgb(64.5, 80.4, 96.5)");
    await page.step();
    assert.deepEqual(Array.from(page.requests.at(-1).payload.theme.background), [65, 80, 97]);
    const count = page.requests.length;
    await page.step();
    assert.equal(page.requests.length, count, "同色帧不重复通信，但过渡期间仍继续采样");
    assert.equal(page.frames.length, 1);
    page.variables.set("--bg", "#fafafa");
    page.event("transitionend");
    await page.step();
    assert.deepEqual(Array.from(page.requests.at(-1).payload.theme.background), [250, 250, 250]);
    assert.equal(page.frames.length, 0, "渐变结束不遗留永久逐帧轮询");
  });
});

test("连续改色取消旧过渡后继续新过渡，不相关动画和减少动画模式不启动持续采样", async () => {
  await withSimulatedBridge(async page => {
    await page.step();
    page.event("transitionrun", "--bg", {});
    page.event("transitionrun", "opacity");
    assert.equal(page.frames.length, 0);
    page.event("transitionrun");
    page.event("transitioncancel");
    page.event("transitionrun");
    await page.step();
    assert.equal(page.frames.length, 1);
    page.event("transitioncancel");
    await page.step();
    assert.equal(page.frames.length, 0);
    page.variables.set("--bg", "#ffffff");
    page.changed();
    await page.step();
    assert.deepEqual(Array.from(page.requests.at(-1).payload.theme.background), [255, 255, 255]);
    assert.equal(page.frames.length, 0, "没有 CSS 过渡时直接同步当前颜色，不伪造额外动画");
  });
});

test("隐藏窗口停止过渡采样，恢复时重新同步实际颜色", async () => {
  await withSimulatedBridge(async page => {
    await page.step();
    page.event("transitionrun");
    page.document.visibilityState = "hidden";
    page.documentEvents.get("visibilitychange")();
    await page.step();
    assert.equal(page.frames.length, 0);
    page.variables.set("--bg", "#eeeeee");
    page.document.visibilityState = "visible";
    page.documentEvents.get("visibilitychange")();
    await page.step();
    assert.deepEqual(Array.from(page.requests.at(-1).payload.theme.background), [238, 238, 238]);
    assert.equal(page.frames.length, 0);
  });
});

test("任务栏角标桥串行同步并合并连续数字，读完后能清零且拒绝非法计数", async () => {
  const { host, requests, completions } = createDeferredTauriHost();
  await withWebScript("unread-bridge.js", { window: host }, async () => {
    const badge = host.__ELVES_UNREAD_BADGE__;
    badge.setCount(1);
    badge.setCount(2);
    badge.setCount(3);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].command, "client_unread_badge");
    completions.shift()();
    await nextTurn();
    assert.equal(requests[1].payload.count, 3, "不积压过期的中间计数");
    badge.setCount(0);
    completions.shift()();
    await nextTurn();
    assert.equal(requests[2].payload.count, 0);
    completions.shift()();
    await nextTurn();
    for (const count of [0, -1, NaN, Infinity, 1.5, 0x100000000]) badge.setCount(count);
    assert.equal(requests.length, 3);
  });
});

test("任务栏桥在一次失败后允许相同计数重试，子框架不能上报应用数字", async () => {
  let requests = 0;
  const host = {
    __TAURI__: {
      core: {
        invoke: async () => {
          if (++requests === 1) throw new Error("暂时不可用");
        },
      },
    },
  };
  host.top = host;
  await withWebScript("unread-bridge.js", { window: host }, async () => {
    host.__ELVES_UNREAD_BADGE__.setCount(2);
    await nextTurn();
    host.__ELVES_UNREAD_BADGE__.setCount(2);
    await nextTurn();
    assert.equal(requests, 2);
  });
  const child = { top: host };
  await withWebScript("unread-bridge.js", { window: child }, () => {
    assert.equal(child.__ELVES_UNREAD_BADGE__, undefined);
  });
});

test("关于弹窗方案 C：512×288 双栏布局、深浅主题热同步、无复制入口且支持确认与 Esc 关闭", async () => {
  const [html, css, desktop] = await Promise.all([
    readFile(new URL("web/about.html", base), "utf8"),
    readFile(new URL("web/about.css", base), "utf8"),
    readFile(new URL("src-tauri/src/desktop.rs", base), "utf8"),
  ]);
  assert.match(desktop, /\.inner_size\(512\.0,\s*288\.0\)/);
  assert.match(desktop, /append_pair\("theme",\s*if dark \{ "dark" \} else \{ "light" \}\)/);
  const desktopCode = desktop.replace(/\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, match => (match.startsWith('"') ? match : ""));
  assert.match(desktopCode, /fn apply_about_window_state\([^{}]*\)\s*\{[^{}]*apply_native_titlebar_dark_mode\(window,\s*dark\);/);
  assert.match(desktop, /builder = builder\.with_environment\(environment\.0\);/, "关于窗口应复用主 WebView2 Environment 避免冷启动独立进程树");
  assert.match(desktop, /fn schedule_about_window_prewarm\(/, "主窗口就绪后应延迟静默预热隐藏的关于窗口");
  assert.match(
    desktop,
    /WindowEvent::CloseRequested \{ api, \.\. \}[\s\S]*?api\.prevent_close\(\);[\s\S]*?hide_about_window\(&close_window,\s*true\)/,
    "非退出期关闭关于窗口应走统一隐藏复用逻辑",
  );
  assert.match(desktop, /fn client_close_about\([\s\S]*?hide_about_window\(&window,\s*true\)/, "确认按钮与 Esc 关闭关于窗口应复用统一隐藏逻辑");
  assert.match(
    desktop,
    /fn hide_about_window\([^{}]*\)[^{]*\{[\s\S]*?set_about_window_cloaked\(window,\s*true\);[\s\S]*?window\.hide\(\);[\s\S]*?set_about_webview_visible\(window,\s*false\);/,
    "隐藏关于窗口应按 cloak -> hide -> SetIsVisible(false) 顺序执行",
  );
  assert.match(
    desktop,
    /fn show_about_window\([^{}]*\)[^{]*\{[\s\S]*?set_about_webview_visible\(window,\s*true\);[\s\S]*?set_about_window_cloaked\(window,\s*false\);[\s\S]*?window\.show\(\)/,
    "显示关于窗口应先唤醒 WebView2 再解除 cloak 并显示",
  );
  assert.match(
    desktop,
    /if window\.label\(\) == WINDOW_LABEL[\s\S]*?get_webview_window\("elves-about"\)[\s\S]*?about_window\.is_visible\(\)\.unwrap_or\(false\)/,
    "隐藏复用期间应跳过关于窗口主题脚本推送",
  );
  assert.match(
    desktop,
    /apply_native_titlebar_dark_mode\(&window,\s*dark\);[\s\S]*?set_about_window_cloaked\(&window,\s*true\);[\s\S]*?apply_controller_visible\(&controller,\s*false\);/,
    "预热创建后的关于窗口应初始 cloak 并隐藏 WebView2 合成器",
  );
  assert.match(html, /class="about-rail"/);
  assert.match(html, /class="about-metrics"/);
  assert.match(html, /id="about-homepage"/);
  assert.match(html, /<span>项目地址<\/span>/);
  assert.doesNotMatch(html, /项目主页/);
  assert.match(html, /id="about-confirm"/);
  const htmlBody = html.replace(/<!--[\s\S]*?-->/g, "");
  assert.doesNotMatch(htmlBody, /复制|copy/i, "用户明确要求关于弹窗不提供复制功能");
  assert.match(
    css,
    /\.about-layout\{[^}]*grid-template-columns:152px minmax\(0,1fr\)|\.about-layout\s*\{[\s\S]*?grid-template-columns:\s*152px minmax\(0,\s*1fr\)/,
  );
  assert.match(css, /\.about-btn\s*\{[\s\S]*?height:\s*36px;/);
  assert.match(css, /\.about-btn:focus-visible\s*\{[\s\S]*?outline:\s*1px solid var\(--focus-ring\);[\s\S]*?outline-offset:\s*-1px;/);
  assert.match(css, /:root\[data-theme="dark"\]/);

  const listeners = { click: null, keydown: null };
  const elements = new Map([
    ["about-version", { textContent: "", title: "" }],
    ["about-resource-revision", { textContent: "", title: "" }],
    ["about-error", { textContent: "", hidden: true }],
    [
      "about-confirm",
      {
        disabled: false,
        addEventListener: (name, fn) => {
          if (name === "click") listeners.click = fn;
        },
      },
    ],
  ]);
  const root = { dataset: {} };
  const invokes = [];
  let failOnce = true;
  const host = {
    __TAURI__: {
      core: {
        invoke: async command => {
          invokes.push(command);
          if (failOnce) {
            failOnce = false;
            throw new Error("窗口正忙");
          }
        },
      },
    },
  };
  await withWebScript(
    "about.js",
    {
      window: host,
      location: { href: "http://tauri.localhost/about.html?version=1.0.0&resourceRevision=2026120329&theme=dark" },
      document: {
        documentElement: root,
        getElementById: id => elements.get(id) || null,
        addEventListener: (name, fn) => {
          if (name === "keydown") listeners.keydown = fn;
        },
      },
    },
    async () => {
      assert.equal(root.dataset.theme, "dark");
      assert.equal(elements.get("about-version").textContent, "1.0.0");
      assert.equal(elements.get("about-resource-revision").textContent, "2026120329");
      host.__elvesApplyAboutTheme("light");
      assert.equal(root.dataset.theme, "light", "主窗口切换浅色时应支持原地热切换关于页主题");

      let prevented = false;
      listeners.keydown({
        key: "Escape",
        isComposing: false,
        preventDefault: () => {
          prevented = true;
        },
      });
      await nextTurn();
      assert.equal(prevented, true);
      assert.deepEqual(invokes, ["client_close_about"]);
      assert.equal(elements.get("about-error").hidden, false);
      assert.match(elements.get("about-error").textContent, /关闭失败：Error: 窗口正忙/);
      assert.equal(elements.get("about-confirm").disabled, false, "关闭失败后恢复确认按钮");

      listeners.click();
      await nextTurn();
      assert.deepEqual(invokes, ["client_close_about", "client_close_about"]);
      assert.equal(elements.get("about-error").hidden, true);
      assert.equal(elements.get("about-confirm").disabled, false, "隐藏复用成功后应立即复位确认按钮");

      host.__elvesPrepareAbout("dark");
      assert.equal(root.dataset.theme, "dark");
      listeners.keydown({ key: "Escape", isComposing: false, preventDefault() {} });
      await nextTurn();
      assert.deepEqual(invokes, ["client_close_about", "client_close_about", "client_close_about"], "二次打开后 Esc 仍可正常关闭");
    },
  );
});

test("系统托盘移除最小化/最大化/刷新三项，顶栏帮助菜单补充检查更新入口", async () => {
  const desktop = await readFile(new URL("src-tauri/src/desktop.rs", base), "utf8");
  const trayFn = desktop.slice(desktop.indexOf("fn install_tray("), desktop.indexOf("fn build_file_menu_spec("));
  const trayCode = trayFn.replace(/^\s*\/\/.*$/gm, "");
  assert.match(trayCode, /MenuItem::with_id\(app, "show", "打开 Elves"/);
  assert.match(trayCode, /MenuItem::with_id\(app, "open_manager", "打开代理管理器"/);
  assert.match(trayCode, /MenuItem::with_id\(app, "check_update", "检查更新"/);
  assert.match(trayCode, /MenuItem::with_id\(app, "quit", "退出程序"/);
  assert.doesNotMatch(trayCode, /"hide"|"maximize"|"refresh"|最小化到托盘|最大化 \/ 还原|刷新页面/);

  const helpFn = desktop.slice(desktop.indexOf("fn build_help_menu_spec("), desktop.indexOf("pub(crate) fn popup_app_menu("));
  assert.match(helpFn, /id: "help_check_update"\.into\(\)[\s\S]*?icon: MenuIcon::Update[\s\S]*?label: "检查更新"\.into\(\)/);
  assert.match(helpFn, /id: "help_project"\.into\(\)[\s\S]*?icon: MenuIcon::GitHub[\s\S]*?label: "项目地址"\.into\(\)[\s\S]*?id: "help_about"\.into\(\)/);
  const dispatchFn = desktop.slice(desktop.indexOf("pub(crate) fn dispatch_app_menu_action("), desktop.indexOf("fn manager_executable_beside("));
  assert.match(dispatchFn, /"help_check_update"\s*\|\s*"check_update"\s*=>/);
  assert.match(dispatchFn, /"help_project"\s*=>\s*open_external\(Url::parse\(crate::updates::PROJECT_URL\)\.unwrap\(\)\)/);
  assert.doesNotMatch(dispatchFn, /"hide"\s*=>|"maximize"\s*=>|"refresh"\s*=>/);
});
