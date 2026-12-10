import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { installSessionActiveAnimationSync, syncSessionActiveAnimations } from "../assets/harness/ui/icons.js";
import { loadHarnessCss } from "./harness-css-helper.mjs";
import { loadHarnessAppSource } from "./harness-source.mjs";
import { spawnHidden } from "./hidden-process.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets", "harness");

test("installSessionActiveAnimationSync 单元测试：对齐星轨彗星动画、忽略无关动效与异常状态", async () => {
  const listeners = new Map();
  const preExistingOrbit = { animationName: "session-active-orbit", playState: "running", startTime: 420, timeline: { currentTime: 900 } };
  const preExistingHalo = { animationName: "session-active-halo", playState: "running", startTime: 420, timeline: { currentTime: 900 } };
  const preExistingOther = { animationName: "thread-spin", playState: "running", startTime: 420, timeline: { currentTime: 900 } };
  const pausedOrbit = { animationName: "session-active-orbit", playState: "paused", startTime: 300, timeline: { currentTime: 900 } };
  const nullTimelineOrbit = { animationName: "session-active-orbit", playState: "running", startTime: 300, timeline: { currentTime: null } };

  const fakeDoc = {
    addEventListener(type, fn, capture) {
      listeners.set(`${type}:${Boolean(capture)}`, fn);
    },
    removeEventListener(type, fn, capture) {
      const key = `${type}:${Boolean(capture)}`;
      if (listeners.get(key) === fn) listeners.delete(key);
    },
    getAnimations() {
      return [preExistingOrbit, preExistingHalo, preExistingOther, pausedOrbit, nullTimelineOrbit];
    }
  };

  const cleanup = installSessionActiveAnimationSync(fakeDoc);
  assert.equal(preExistingOrbit.startTime, 0, "安装时应把已有运行中彗星旋转动画对齐到 0");
  assert.equal(preExistingHalo.startTime, 0, "安装时应把已有运行中彗星光晕动画对齐到 0");
  assert.equal(preExistingOther.startTime, 420, "不得修改非彗星动画的 startTime");
  assert.equal(pausedOrbit.startTime, 300, "不得修改 paused 动画的 startTime");
  assert.equal(nullTimelineOrbit.startTime, 300, "时间轴未就绪时不得强改 startTime");

  const handler = listeners.get("animationstart:true");
  assert.equal(typeof handler, "function", "应在 capture 阶段注册 animationstart 监听");

  // 1) 无关动效不触发 getAnimations()，零额外开销
  let unrelatedQueried = false;
  handler({
    animationName: "ui-shimmer",
    target: { getAnimations() { unrelatedQueried = true; return []; } }
  });
  assert.equal(unrelatedQueried, false, "非彗星动画不应调用 target.getAnimations()");

  // 2) 新启动的彗星动画对齐到 startTime = 0，且只影响当前触发的关键帧名
  const lateOrbit = { animationName: "session-active-orbit", playState: "running", startTime: 1850, timeline: { currentTime: 1850 } };
  const lateOther = { animationName: "other-anim", playState: "running", startTime: 1850, timeline: { currentTime: 1850 } };
  handler({
    animationName: "session-active-orbit",
    target: { getAnimations: () => [lateOrbit, lateOther] }
  });
  assert.equal(lateOrbit.startTime, 0);
  assert.equal(lateOther.startTime, 1850);

  // 3) startTime setter 抛错或无 getAnimations 时静默容错，不阻断页面
  const throwingAnim = {
    animationName: "session-active-halo",
    playState: "running",
    get startTime() { return 999; },
    set startTime(_) { throw new Error("read-only"); }
  };
  assert.doesNotThrow(() => {
    handler({ animationName: "session-active-halo", target: { getAnimations: () => [throwingAnim] } });
    handler({ animationName: "session-active-orbit", target: {} });
  });

  cleanup();
  assert.equal(listeners.size, 0, "清理函数应完整移除监听");

  // 4) syncSessionActiveAnimations 精准作用域：优先仅查星轨节点，无运行会话时零 getAnimations() 调用，
  // 且页面隐藏（document.hidden 或 data-page-hidden="true"）时不触碰暂停态动画。
  let docGetAnimationsCalls = 0;
  let queryCalls = [];
  let pageHiddenAttr = "false";
  let matchedNodes = [];
  const scopedDoc = {
    hidden: false,
    documentElement: {
      getAttribute: name => (name === "data-page-hidden" ? pageHiddenAttr : null),
    },
    querySelectorAll(selector) {
      queryCalls.push(selector);
      return matchedNodes;
    },
    getAnimations() {
      docGetAnimationsCalls += 1;
      return [];
    }
  };
  syncSessionActiveAnimations(scopedDoc);
  assert.deepEqual(queryCalls, [".session-active-rotor, .session-active-halo"]);
  assert.equal(docGetAnimationsCalls, 0, "存在 querySelectorAll 时不得退化扫描全文档 doc.getAnimations()");

  const resumedOrbit = { animationName: "session-active-orbit", playState: "running", startTime: 920, timeline: { currentTime: 2400 } };
  const resumedHalo = { animationName: "session-active-halo", playState: "running", startTime: 920, timeline: { currentTime: 2400 } };
  const unrelatedAnim = { animationName: "thread-spin", playState: "running", startTime: 880, timeline: { currentTime: 2400 } };
  matchedNodes = [
    { getAnimations: () => [resumedOrbit, unrelatedAnim] },
    { getAnimations: () => [resumedHalo] },
  ];

  // 页面隐藏期间直接跳过，不得触碰动画
  pageHiddenAttr = "true";
  syncSessionActiveAnimations(scopedDoc);
  assert.equal(resumedOrbit.startTime, 920, "data-page-hidden=true 时不得修改动画 startTime");
  scopedDoc.hidden = true;
  pageHiddenAttr = "false";
  syncSessionActiveAnimations(scopedDoc);
  assert.equal(resumedOrbit.startTime, 920, "document.hidden=true 时不得修改动画 startTime");

  // 恢复可见后精准对齐全部星轨节点，不影响无关动画且不扫描全文档
  scopedDoc.hidden = false;
  pageHiddenAttr = "false";
  syncSessionActiveAnimations(scopedDoc);
  assert.equal(resumedOrbit.startTime, 0, "切回前台同步调用后旋转动画 startTime 必须归零");
  assert.equal(resumedHalo.startTime, 0, "切回前台同步调用后光晕动画 startTime 必须归零");
  assert.equal(unrelatedAnim.startTime, 880, "不得影响无关动画");
  assert.equal(docGetAnimationsCalls, 0, "精准节点同步不得触发全文档 doc.getAnimations()");

  // 5) 入口与生命周期显式联动契约
  const [appJs, pageLifecycleJs] = await Promise.all([
    readFile(path.join(HARNESS_ROOT, "app.js"), "utf8"),
    readFile(path.join(HARNESS_ROOT, "features", "session", "page-lifecycle.js"), "utf8"),
  ]);
  const css = loadHarnessCss();
  assert.match(appJs, /import\s*\{\s*installSessionActiveAnimationSync\s*\}\s*from\s*"\.\/ui\/icons\.js"/);
  assert.match(appJs, /installSessionActiveAnimationSync\(\);/);
  assert.match(pageLifecycleJs, /import\s*\{\s*syncSessionActiveAnimations\s*\}\s*from\s*"\.\.\/\.\.\/ui\/icons\.js"/);
  assert.match(pageLifecycleJs, /flushDeferredSidebarRender/);
  assert.match(
    pageLifecycleJs,
    /const syncPageHiddenAttribute[\s\S]*?flushDeferredSidebarRender\(\)[\s\S]*?syncSessionActiveAnimations\(\)/,
    "syncPageHiddenAttribute 解除隐藏态后须先补齐延后的侧栏 DOM 渲染，再同步重对齐星轨彗星"
  );
  assert.ok(css.getKeyframes("session-active-orbit").length > 0, "须定义 @keyframes session-active-orbit");
  assert.ok(css.getKeyframes("session-active-halo").length > 0, "须定义 @keyframes session-active-halo");
  assert.ok(
    css.hasDeclaration(
      sel => sel.startsWith(':root[data-page-hidden="true"]'),
      "animation-play-state",
      "paused",
      { important: true }
    ),
    ':root[data-page-hidden="true"] 须声明 animation-play-state: paused !important'
  );
});

test("隐藏态 renderSidebar 仅更新过滤与托盘未读角标、跳过 DOM 重排，回前台经 flushDeferredSidebarRender 补绘", async () => {
  const { section } = await loadHarnessAppSource();
  const root = {
    children: [],
    scrollTop: 0,
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  let sessionFilterCalls = 0;
  let sideUnreadCalls = 0;
  let filterDeletedCalls = 0;
  let filterSideCalls = 0;
  let badgeSyncCalls = 0;
  let domRenderPassCount = 0;

  const ctx = {
    document: { hidden: true, activeElement: null },
    sidebar: { recent: [{ id: "t1", hasUnreadTurn: true }], pinnedThreads: [], projects: [], preferences: { mode: "recent" } },
    priorityStatusStorageProjectionOnly: false,
    $: sel => (sel === "#sidebar-content" ? root : null),
    renderSessionFilter() { sessionFilterCalls += 1; },
    syncSideThreadUnread() { sideUnreadCalls += 1; },
    filterDeletedSidebar() { filterDeletedCalls += 1; },
    filterSideThreadSidebar() { filterSideCalls += 1; },
    syncClientUnreadBadge() { badgeSyncCalls += 1; },
    restoreSidebarPreferences() { domRenderPassCount += 1; throw new Error("STOP_AFTER_DOM_ENTER"); },
  };
  vm.createContext(ctx);
  vm.runInContext(section("function renderSidebar("), ctx);

  // 1) 隐藏态多次触发 renderSidebar：仅做过滤与托盘未读同步，绝不触碰侧栏 DOM
  ctx.renderSidebar();
  ctx.renderSidebar();
  assert.equal(filterDeletedCalls, 2);
  assert.equal(filterSideCalls, 2);
  assert.equal(badgeSyncCalls, 2, "隐藏态仍须实时更新桌面托盘未读角标");
  assert.equal(sessionFilterCalls, 0, "隐藏态不得执行筛选器 DOM 渲染");
  assert.equal(sideUnreadCalls, 0, "隐藏态不得执行侧边按钮 DOM 更新");
  assert.equal(domRenderPassCount, 0, "隐藏态不得进入侧栏 DOM 渲染流程");
  assert.equal(root._sidebarHiddenDeferred, true);
  assert.equal(ctx.flushDeferredSidebarRender(), false, "仍处于隐藏态时 flush 不应提前渲染");

  // 2) 切回可见态：flushDeferredSidebarRender 立即消费脏标记并同步执行一次 renderSidebar
  ctx.document.hidden = false;
  assert.throws(() => ctx.flushDeferredSidebarRender(), /STOP_AFTER_DOM_ENTER/);
  assert.equal(sessionFilterCalls, 1);
  assert.equal(sideUnreadCalls, 1);
  assert.equal(domRenderPassCount, 1);
  assert.equal(root._sidebarHiddenDeferred, false);
  assert.equal(ctx.flushDeferredSidebarRender(), false, "无挂起更新时再次 flush 应为空操作");

  // 3) 仅包含只读 storage 投影的隐藏态更新，恢复补绘时应保持 priorityStatusStorageProjectionOnly=true
  let observedProjectionFlag = null;
  ctx.restoreSidebarPreferences = () => {
    observedProjectionFlag = ctx.priorityStatusStorageProjectionOnly;
    throw new Error("STOP_PROJECTION_CHECK");
  };
  ctx.document.hidden = true;
  ctx.priorityStatusStorageProjectionOnly = true;
  ctx.renderSidebar();
  ctx.priorityStatusStorageProjectionOnly = false;
  ctx.document.hidden = false;
  assert.throws(() => ctx.flushDeferredSidebarRender(), /STOP_PROJECTION_CHECK/);
  assert.equal(observedProjectionFlag, true, "隐藏期纯只读投影延后补绘须保持只读标记防止回写 localStorage");
  assert.equal(ctx.priorityStatusStorageProjectionOnly, false, "补绘结束后必须恢复只读标记");

  // 4) 隐藏期先有纯只读投影、后夹杂本页权威更新时，恢复补绘须降级为权威模式（false）
  observedProjectionFlag = null;
  ctx.document.hidden = true;
  ctx.priorityStatusStorageProjectionOnly = true;
  ctx.renderSidebar();
  ctx.priorityStatusStorageProjectionOnly = false;
  ctx.renderSidebar();
  ctx.document.hidden = false;
  assert.throws(() => ctx.flushDeferredSidebarRender(), /STOP_PROJECTION_CHECK/);
  assert.equal(observedProjectionFlag, false, "混合权威更新后恢复补绘须取消只读标记");

  // 5) 冷启动隐藏态（#sidebar-content 尚不存在或 sidebar 为 null）不得抛错
  const savedSidebar = ctx.sidebar;
  const savedDollar = ctx.$;
  ctx.document.hidden = true;
  ctx.$ = () => null;
  assert.doesNotThrow(() => ctx.renderSidebar());
  ctx.sidebar = null;
  ctx.$ = savedDollar;
  assert.doesNotThrow(() => ctx.renderSidebar());
  ctx.document.hidden = false;
  assert.equal(ctx.flushDeferredSidebarRender(), true, "sidebar 曾置空后回到可见态仍应正常消费挂起标记并在 !sidebar 时安全早退");
  assert.equal(root._sidebarHiddenDeferred, false);
  ctx.sidebar = savedSidebar;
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
      throw new Error(`Page eval error: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
    }
    return result.result?.value;
  }
  async close() {
    try { this.ws.close(); } catch {}
  }
}

async function startFixtureServer() {
  const mime = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
  };
  const fixtureHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <div id="stage"></div>
  <div id="hidden-box" style="display:none"></div>
  <div id="unrelated" style="margin-top:24px;width:16px;height:16px;animation:thread-spin .7s linear infinite"></div>
</body>
</html>`;
  const server = http.createServer(async (req, res) => {
    const reqPath = (req.url || "/").split("?")[0];
    if (reqPath === "/__comet-sync-fixture.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(fixtureHtml);
      return;
    }
    const target = path.resolve(HARNESS_ROOT, `.${reqPath}`);
    if (!target.startsWith(HARNESS_ROOT)) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      const data = await readFile(target);
      res.writeHead(200, { "Content-Type": mime[path.extname(target)] || "application/octet-stream" });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test("真实无头 Chromium 验收：分时挂载与隐藏重显的星轨彗星完全同相位且不影响无关动画", async t => {
  const executable = await findChromiumExecutable();
  if (!executable) {
    t.skip("本机未检测到 Chromium/Edge，跳过真实浏览器验证");
    return;
  }
  const { server, baseUrl } = await startFixtureServer();
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "elves-comet-sync-cdp-"));
  const chrome = spawnHidden(executable, [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank"
  ], { stdio: ["ignore", "pipe", "pipe"] });

  let wsEndpoint = "";
  let stderrBuf = "";
  chrome.stderr.on("data", chunk => {
    stderrBuf += String(chunk);
    const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (match) wsEndpoint = match[1];
  });
  const deadline = Date.now() + 15000;
  while (!wsEndpoint && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 80));
  }
  assert.ok(wsEndpoint, `未能获取 Chromium CDP 端点: ${stderrBuf}`);

  const listUrl = wsEndpoint.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "/json/list");
  const pages = await (await fetch(listUrl)).json();
  const target = pages.find(p => p.type === "page" && p.webSocketDebuggerUrl);
  assert.ok(target, "未找到可用页面目标");
  const cdp = new CdpClient(target.webSocketDebuggerUrl);

  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", { url: `${baseUrl}/__comet-sync-fixture.html` });
    await new Promise(r => setTimeout(r, 300));

    const result = await cdp.eval(`(async () => {
      const { icon, installSessionActiveAnimationSync } = await import("/ui/icons.js");
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const raf = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      let orbitStartCount = 0;
      let haloStartCount = 0;
      document.addEventListener("animationstart", e => {
        if (e.animationName === "session-active-orbit") orbitStartCount += 1;
        if (e.animationName === "session-active-halo") haloStartCount += 1;
      }, true);

      installSessionActiveAnimationSync();

      const stage = document.getElementById("stage");
      const hiddenBox = document.getElementById("hidden-box");
      const makeItem = id => {
        const wrap = document.createElement("span");
        wrap.className = "thread-state active";
        wrap.id = id;
        wrap.append(icon("sessionActive"));
        return wrap;
      };

      // 先放进隐藏容器（不应启动动画），同时立即挂载 A
      hiddenBox.append(makeItem("comet-c"));
      stage.append(makeItem("comet-a"));
      await sleep(320);

      // 错峰 320ms 挂载 B，再延迟挂载一个无关旋转控件
      stage.append(makeItem("comet-b"));
      const lateSpinner = document.createElement("span");
      lateSpinner.id = "late-spinner";
      lateSpinner.style.cssText = "display:inline-block;width:16px;height:16px;animation:thread-spin .7s linear infinite";
      stage.append(lateSpinner);
      await sleep(320);

      // 再次错峰 320ms 后显示原本 display:none 的 C
      hiddenBox.style.display = "block";
      await raf();
      await sleep(80);
      await raf();

      const readComet = id => {
        const root = document.getElementById(id);
        const rotor = root.querySelector(".session-active-rotor");
        const halo = root.querySelector(".session-active-halo");
        const rotorAnim = rotor.getAnimations().find(a => a.animationName === "session-active-orbit");
        const haloAnim = halo.getAnimations().find(a => a.animationName === "session-active-halo");
        return {
          rotorStart: rotorAnim?.startTime ?? null,
          rotorCurrent: rotorAnim?.currentTime ?? null,
          rotorTransform: getComputedStyle(rotor).transform,
          haloStart: haloAnim?.startTime ?? null,
          haloCurrent: haloAnim?.currentTime ?? null,
          haloTransform: getComputedStyle(halo).transform,
          haloOpacity: getComputedStyle(halo).opacity,
        };
      };

      const a = readComet("comet-a");
      const b = readComet("comet-b");
      const c = readComet("comet-c");
      const lateSpinnerAnim = lateSpinner.getAnimations().find(an => an.animationName === "thread-spin");

      return {
        a, b, c,
        orbitStartCount,
        haloStartCount,
        lateSpinnerStart: lateSpinnerAnim?.startTime ?? null,
      };
    })()`);

    assert.equal(result.a.rotorStart, 0, "A 旋转 startTime 应对齐为 0");
    assert.equal(result.b.rotorStart, 0, "B 旋转 startTime 应对齐为 0");
    assert.equal(result.c.rotorStart, 0, "隐藏后重显的 C 旋转 startTime 应对齐为 0");
    assert.equal(result.a.haloStart, 0, "A 光晕 startTime 应对齐为 0");
    assert.equal(result.b.haloStart, 0, "B 光晕 startTime 应对齐为 0");
    assert.equal(result.c.haloStart, 0, "C 光晕 startTime 应对齐为 0");

    assert.equal(result.a.rotorCurrent, result.b.rotorCurrent, "A 与 B 的旋转 currentTime 必须完全一致");
    assert.equal(result.b.rotorCurrent, result.c.rotorCurrent, "B 与 C 的旋转 currentTime 必须完全一致");
    assert.equal(result.a.rotorTransform, result.b.rotorTransform, "A 与 B 的计算旋转矩阵必须完全一致");
    assert.equal(result.b.rotorTransform, result.c.rotorTransform, "B 与 C 的计算旋转矩阵必须完全一致");
    assert.equal(result.a.haloOpacity, result.b.haloOpacity, "A 与 B 的光晕透明度必须完全一致");
    assert.equal(result.b.haloOpacity, result.c.haloOpacity, "B 与 C 的光晕透明度必须完全一致");

    assert.equal(result.orbitStartCount, 3, "3 个彗星的旋转 animationstart 不得因对齐产生重入循环");
    assert.equal(result.haloStartCount, 3, "3 个彗星的光晕 animationstart 不得因对齐产生重入循环");
    assert.ok(result.lateSpinnerStart > 0, `无关动画 thread-spin 的 startTime 不应被归零，实测=${result.lateSpinnerStart}`);

    // 模拟桌面端最小化/托盘隐藏/窗口遮挡（data-page-hidden="true" -> animation-play-state:paused）
    // 经 page-lifecycle.js 的 syncPageHiddenAttribute 路径同步解除暂停并调用 syncSessionActiveAnimations()，
    // 验证隐藏期保持 paused 休眠、恢复瞬间零首帧闪跳，且多轮隐显与隐藏期挂载后全部彗星严格同相位。
    const afterPauseResume = await cdp.eval(`(async () => {
      const { icon, syncSessionActiveAnimations } = await import("/ui/icons.js");
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const raf = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const stage = document.getElementById("stage");
      const setPageHidden = hidden => {
        document.documentElement.dataset.pageHidden = hidden ? "true" : "false";
        if (!hidden) syncSessionActiveAnimations();
      };
      const makeItem = id => {
        const wrap = document.createElement("span");
        wrap.className = "thread-state active";
        wrap.id = id;
        wrap.append(icon("sessionActive"));
        return wrap;
      };
      const readComet = id => {
        const root = document.getElementById(id);
        const rotor = root.querySelector(".session-active-rotor");
        const halo = root.querySelector(".session-active-halo");
        const rotorAnim = rotor.getAnimations().find(a => a.animationName === "session-active-orbit");
        const haloAnim = halo.getAnimations().find(a => a.animationName === "session-active-halo");
        return {
          rotorPlay: rotorAnim?.playState ?? null,
          rotorStart: rotorAnim?.startTime ?? null,
          rotorCurrent: rotorAnim?.currentTime ?? null,
          rotorTransform: getComputedStyle(rotor).transform,
          haloPlay: haloAnim?.playState ?? null,
          haloStart: haloAnim?.startTime ?? null,
          haloCurrent: haloAnim?.currentTime ?? null,
          haloOpacity: getComputedStyle(halo).opacity,
        };
      };

      // 第 1 次隐藏：期间新增隐藏期挂载的 comet-e，验证隐藏期确实进入 paused 休眠
      setPageHidden(true);
      await sleep(260);
      stage.append(makeItem("comet-e"));
      await sleep(160);
      const pausedSnapshot = {
        a: readComet("comet-a"),
        e: readComet("comet-e"),
      };

      // 第 1 次恢复：验证同步返回瞬间（首帧绘制前）startTime 已归零，随后新增 comet-f
      setPageHidden(false);
      const immediateRestore = {
        a: readComet("comet-a"),
        e: readComet("comet-e"),
      };
      await raf();
      await sleep(140);
      stage.append(makeItem("comet-f"));
      await raf();

      // 第 2 次隐藏并恢复后新增 comet-g
      setPageHidden(true);
      await sleep(310);
      setPageHidden(false);
      await raf();
      stage.append(makeItem("comet-g"));
      await raf();
      await sleep(80);
      await raf();

      const lateSpinnerAnim = document.getElementById("late-spinner")
        .getAnimations().find(an => an.animationName === "thread-spin");

      return {
        pausedSnapshot,
        immediateRestore,
        a: readComet("comet-a"),
        e: readComet("comet-e"),
        f: readComet("comet-f"),
        g: readComet("comet-g"),
        lateSpinnerStart: lateSpinnerAnim?.startTime ?? null,
      };
    })()`);

    assert.equal(afterPauseResume.pausedSnapshot.a.rotorPlay, "paused", "隐藏期既有彗星必须保持 paused 休眠");
    assert.equal(afterPauseResume.pausedSnapshot.e.rotorPlay, "paused", "隐藏期新挂载彗星必须保持 paused 休眠");
    assert.equal(afterPauseResume.immediateRestore.a.rotorStart, 0, "恢复瞬间首帧绘制前 A 旋转 startTime 即应归零");
    assert.equal(afterPauseResume.immediateRestore.e.rotorStart, 0, "恢复瞬间首帧绘制前 E 旋转 startTime 即应归零");
    for (const [label, item] of [["A", afterPauseResume.a], ["隐藏期挂载 E", afterPauseResume.e], ["恢复1后挂载 F", afterPauseResume.f], ["恢复2后挂载 G", afterPauseResume.g]]) {
      assert.equal(item.rotorPlay, "running", `${label} 恢复后必须处于 running 状态`);
      assert.equal(item.rotorStart, 0, `${label} 经后台暂停恢复后旋转 startTime 必须仍对齐为 0`);
      assert.equal(item.haloStart, 0, `${label} 经后台暂停恢复后光晕 startTime 必须仍对齐为 0`);
    }
    assert.equal(afterPauseResume.a.rotorCurrent, afterPauseResume.e.rotorCurrent, "A 与隐藏期挂载的 E 旋转 currentTime 必须一致");
    assert.equal(afterPauseResume.e.rotorCurrent, afterPauseResume.f.rotorCurrent, "E 与 F 旋转 currentTime 必须一致");
    assert.equal(afterPauseResume.f.rotorCurrent, afterPauseResume.g.rotorCurrent, "F 与 G 旋转 currentTime 必须一致");
    assert.equal(afterPauseResume.a.rotorTransform, afterPauseResume.e.rotorTransform, "A 与 E 旋转矩阵必须一致");
    assert.equal(afterPauseResume.e.rotorTransform, afterPauseResume.f.rotorTransform, "E 与 F 旋转矩阵必须一致");
    assert.equal(afterPauseResume.f.rotorTransform, afterPauseResume.g.rotorTransform, "F 与 G 旋转矩阵必须一致");
    assert.equal(afterPauseResume.a.haloOpacity, afterPauseResume.e.haloOpacity, "A 与 E 光晕透明度必须一致");
    assert.equal(afterPauseResume.e.haloOpacity, afterPauseResume.g.haloOpacity, "E 与 G 光晕透明度必须一致");
    assert.ok(afterPauseResume.lateSpinnerStart > 0, `隐藏恢复重对齐不得影响无关动画 thread-spin，实测=${afterPauseResume.lateSpinnerStart}`);

    // 切换 prefers-reduced-motion: reduce 验证仍在 1.4s 轨道保持一致且经隐藏恢复不漂移、不报错
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }]
    });
    const reduced = await cdp.eval(`(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const raf = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      await raf();
      const stage = document.getElementById("stage");
      const { icon, syncSessionActiveAnimations } = await import("/ui/icons.js");
      const d = document.createElement("span");
      d.id = "comet-d";
      d.className = "thread-state active";
      d.append(icon("sessionActive"));
      stage.append(d);
      await raf();
      document.documentElement.dataset.pageHidden = "true";
      await sleep(220);
      document.documentElement.dataset.pageHidden = "false";
      syncSessionActiveAnimations();
      await raf();
      await sleep(60);
      await raf();
      const readOrbit = id => {
        const rotor = document.getElementById(id).querySelector(".session-active-rotor");
        const anim = rotor.getAnimations().find(a => a.animationName === "session-active-orbit");
        return {
          start: anim?.startTime ?? null,
          current: anim?.currentTime ?? null,
          duration: anim?.effect?.getTiming?.().duration ?? null,
          transform: getComputedStyle(rotor).transform,
        };
      };
      return { a: readOrbit("comet-a"), d: readOrbit("comet-d") };
    })()`);

    assert.equal(reduced.a.duration, 1400, "减少动态模式下周期应切换为 1400ms");
    assert.equal(reduced.d.duration, 1400, "减少动态模式下新增彗星周期应为 1400ms");
    assert.equal(reduced.a.start, 0);
    assert.equal(reduced.d.start, 0);
    assert.equal(reduced.a.current, reduced.d.current, "减少动态模式下已有与新增彗星经隐藏恢复后 currentTime 必须完全一致");
    assert.equal(reduced.a.transform, reduced.d.transform, "减少动态模式下经隐藏恢复后计算旋转矩阵必须完全一致");

    // 切回正常动效模式（reduce -> no-preference）并同场验证全部 6 处 sessionActive 入口容器经隐藏恢复后严格同相位
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }]
    });
    const restoredAllEntries = await cdp.eval(`(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const raf = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      await raf();
      const stage = document.getElementById("stage");
      const { icon, syncSessionActiveAnimations } = await import("/ui/icons.js");

      // 挂载其余 5 处真实入口容器形态（编辑区发送中、过程明细、查看图像、相关会话菜单、侧边阅读器标签）
      const sendBtn = document.createElement("button");
      sendBtn.className = "send-button";
      const sendIcon = icon("sessionActive");
      sendIcon.id = "entry-send";
      sendIcon.classList.add("send-sending-icon");
      sendBtn.append(sendIcon);

      const toolIcon = icon("sessionActive");
      toolIcon.id = "entry-tool";
      toolIcon.classList.add("tool-state", "is-active");

      const imageIcon = document.createElement("span");
      imageIcon.id = "entry-image";
      imageIcon.className = "image-view-icon is-active";
      imageIcon.innerHTML = icon("sessionActive").innerHTML;

      const menuIcon = icon("sessionActive");
      menuIcon.id = "entry-menu";
      menuIcon.classList.add("session-related-menu-state", "active", "session-related-menu-running");

      const tabIcon = document.createElement("span");
      tabIcon.id = "entry-tab";
      tabIcon.className = "workspace-reader-tab-icon active";
      tabIcon.innerHTML = icon("sessionActive").innerHTML;

      stage.append(sendBtn, toolIcon, imageIcon, menuIcon, tabIcon);
      await raf();

      document.documentElement.dataset.pageHidden = "true";
      await sleep(180);
      document.documentElement.dataset.pageHidden = "false";
      syncSessionActiveAnimations();
      await raf();
      await sleep(70);
      await raf();

      const readEntry = id => {
        const root = document.getElementById(id);
        const rotor = root.querySelector(".session-active-rotor");
        const halo = root.querySelector(".session-active-halo");
        const rotorAnim = rotor.getAnimations().find(a => a.animationName === "session-active-orbit");
        const haloAnim = halo.getAnimations().find(a => a.animationName === "session-active-halo");
        return {
          rotorPlay: rotorAnim?.playState ?? null,
          rotorStart: rotorAnim?.startTime ?? null,
          rotorCurrent: rotorAnim?.currentTime ?? null,
          rotorDuration: rotorAnim?.effect?.getTiming?.().duration ?? null,
          rotorTransform: getComputedStyle(rotor).transform,
          haloPlay: haloAnim?.playState ?? null,
          haloStart: haloAnim?.startTime ?? null,
          haloCurrent: haloAnim?.currentTime ?? null,
          haloOpacity: getComputedStyle(halo).opacity,
        };
      };
      return {
        sidebar: readEntry("comet-a"),
        send: readEntry("entry-send"),
        tool: readEntry("entry-tool"),
        image: readEntry("entry-image"),
        menu: readEntry("entry-menu"),
        tab: readEntry("entry-tab"),
      };
    })()`);

    for (const [label, entry] of Object.entries(restoredAllEntries)) {
      assert.equal(entry.rotorPlay, "running", `${label} 切回正常模式后旋转必须 running`);
      assert.equal(entry.rotorDuration, 1150, `${label} 切回正常模式后旋转周期必须恢复 1150ms`);
      assert.equal(entry.rotorStart, 0, `${label} 旋转 startTime 必须对齐为 0`);
      assert.equal(entry.haloPlay, "running", `${label} 切回正常模式后光晕必须 running`);
      assert.equal(entry.haloStart, 0, `${label} 光晕 startTime 必须对齐为 0`);
      assert.equal(entry.rotorCurrent, restoredAllEntries.sidebar.rotorCurrent, `${label} 与侧栏旋转 currentTime 必须一致`);
      assert.equal(entry.rotorTransform, restoredAllEntries.sidebar.rotorTransform, `${label} 与侧栏旋转矩阵必须一致`);
      assert.equal(entry.haloCurrent, restoredAllEntries.sidebar.haloCurrent, `${label} 与侧栏光晕 currentTime 必须一致`);
      assert.equal(entry.haloOpacity, restoredAllEntries.sidebar.haloOpacity, `${label} 与侧栏光晕透明度必须一致`);
    }

    assert.deepEqual(cdp.exceptions, [], `真实浏览器执行期间不应出现未捕获 JS 异常: ${cdp.exceptions.join("; ")}`);
  } finally {
    await cdp.close();
    try { chrome.kill(); } catch {}
    await new Promise(resolve => server.close(resolve));
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }
});
