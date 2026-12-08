import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { installSessionActiveAnimationSync } from "../assets/harness/ui/icons.js";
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

  // 4) 入口装配契约：app.js 必须导入并调用 installSessionActiveAnimationSync()
  const [appJs, styleCss] = await Promise.all([
    readFile(path.join(HARNESS_ROOT, "app.js"), "utf8"),
    readFile(path.join(HARNESS_ROOT, "style.css"), "utf8"),
  ]);
  assert.match(appJs, /import\s*\{\s*installSessionActiveAnimationSync\s*\}\s*from\s*"\.\/ui\/icons\.js"/);
  assert.match(appJs, /installSessionActiveAnimationSync\(\);/);
  assert.match(styleCss, /@keyframes session-active-orbit\{/);
  assert.match(styleCss, /@keyframes session-active-halo\{/);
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
  <div id="unrelated" class="ui-spinner" style="margin-top:24px"></div>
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
      lateSpinner.className = "ui-spinner";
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

    // 切换 prefers-reduced-motion: reduce 验证仍在 1.4s 轨道保持一致且不报错
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }]
    });
    const reduced = await cdp.eval(`(async () => {
      const raf = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      await raf();
      const stage = document.getElementById("stage");
      const { icon } = await import("/ui/icons.js");
      const d = document.createElement("span");
      d.id = "comet-d";
      d.className = "thread-state active";
      d.append(icon("sessionActive"));
      stage.append(d);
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
    assert.equal(reduced.a.current, reduced.d.current, "减少动态模式下已有与新增彗星 currentTime 必须完全一致");
    assert.equal(reduced.a.transform, reduced.d.transform, "减少动态模式下计算旋转矩阵必须完全一致");

    assert.deepEqual(cdp.exceptions, [], `真实浏览器执行期间不应出现未捕获 JS 异常: ${cdp.exceptions.join("; ")}`);
  } finally {
    await cdp.close();
    try { chrome.kill(); } catch {}
    await new Promise(resolve => server.close(resolve));
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }
});
