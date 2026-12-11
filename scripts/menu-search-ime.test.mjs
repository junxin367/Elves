import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnHidden } from "./hidden-process.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets", "harness");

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
<body style="padding:24px">
  <div id="stage"></div>
</body>
</html>`;
  const server = http.createServer(async (req, res) => {
    const reqPath = (req.url || "/").split("?")[0];
    if (reqPath === "/__menu-search-ime-fixture.html") {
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

test("真实无头 Chromium 验收：中文输入法上屏直接触发项目搜索，且项目搜索仅按项目名匹配", async t => {
  const executable = await findChromiumExecutable();
  if (!executable) {
    t.skip("本机未检测到 Chromium/Edge，跳过真实浏览器验证");
    return;
  }
  const { server, baseUrl } = await startFixtureServer();
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "elves-menu-search-ime-"));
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
    await cdp.send("Page.navigate", { url: `${baseUrl}/__menu-search-ime-fixture.html` });
    await new Promise(r => setTimeout(r, 300));

    const mounted = await cdp.eval(`(async () => {
      const { openPopup, closePopup } = await import("/ui/popup.js");
      const { selectControl, setSelectOptions } = await import("/ui/select.js");
      const { newChatProjectOptions } = await import("/features/composer/creation-state.js");

      const stage = document.getElementById("stage");
      const projects = [
        { id: "p-zero", name: "ZeroOne", roots: ["E:\\\\code\\\\junes\\\\github\\\\ZeroOne"] },
        { id: "p-sc-1", name: "sc_code", roots: ["E:\\\\code\\\\junes\\\\github\\\\sc_code"] },
        { id: "p-sc-2", name: "sc_code", roots: ["D:\\\\code\\\\sc\\\\sc_code"] },
        { id: "p-cpp", name: "CodexPlusPlus", roots: ["E:\\\\code\\\\junes\\\\github\\\\CodexPlusPlus"] },
        { id: "p-meteo", name: "MeteoAlpha", roots: ["E:\\\\code\\\\junes\\\\github\\\\MeteoAlpha"] },
        { id: "p-hdoss", name: "hdoss", roots: ["D:\\\\code\\\\hd\\\\hd_code\\\\web\\\\hdoss"] },
        { id: "p-gitnest", name: "GitNest", roots: ["E:\\\\code\\\\junes\\\\github\\\\GitNest"] },
        { id: "p-ws", name: "workspace", roots: ["E:\\\\code\\\\junes\\\\github\\\\workspace"] },
        { id: "p-pal", name: "pal-mcp-server", roots: ["E:\\\\code\\\\junes\\\\github\\\\pal-mcp-server"] },
      ];
      const projectSelect = selectControl("project-select", "新会话项目", [], "", "new-chat-project-select");
      projectSelect.searchMode = "auto";
      projectSelect.selectFocusSearch = () => true;
      projectSelect.popupClassName = "project-picker-popup";
      projectSelect.popupWidth = 400;
      projectSelect.popupMaxHeight = 400;
      setSelectOptions(projectSelect, newChatProjectOptions(projects));
      stage.append(projectSelect);
      openPopup(projectSelect);

      const input = document.querySelector(".project-picker-popup input.menu-search");
      const readLabels = () => Array.from(
        document.querySelectorAll(".project-picker-popup .popup-options button .menu-item-name"),
        el => el.textContent
      );
      window.__menuSearchHarness = { openPopup, closePopup, selectControl, setSelectOptions, readLabels, stage };
      return {
        placeholder: input?.placeholder || "",
        focused: document.activeElement === input,
        initialCount: readLabels().length,
      };
    })()`);

    assert.equal(mounted.placeholder, "搜索项目名称");
    assert.equal(mounted.focused, true);
    assert.equal(mounted.initialCount, 9);

    // 1) 输入法组合态中不提前筛选
    await cdp.send("Input.imeSetComposition", { text: "git", selectionStart: 3, selectionEnd: 3 });
    const duringIme = await cdp.eval(`({
      value: document.querySelector(".project-picker-popup input.menu-search").value,
      labels: window.__menuSearchHarness.readLabels(),
    })`);
    assert.equal(duringIme.value, "git");
    assert.equal(duringIme.labels.length, 9, "输入法尚未上屏时不应提前筛选");

    // 2) 输入法上屏（不额外按空格），真实浏览器触发 compositionend 后立即按项目名筛选
    await cdp.send("Input.insertText", { text: "git" });
    const afterCommit = await cdp.eval(`({
      value: document.querySelector(".project-picker-popup input.menu-search").value,
      labels: window.__menuSearchHarness.readLabels(),
    })`);
    assert.equal(afterCommit.value, "git");
    assert.deepEqual(
      afterCommit.labels,
      ["GitNest"],
      "输入法上屏 git 后必须立刻只命中项目名含 git 的 GitNest，不得匹配 github 路径或重名路径 description"
    );

    // 3) 再补一个空格也不应命中 github 路径项目
    await cdp.send("Input.insertText", { text: " " });
    const afterSpace = await cdp.eval(`({
      value: document.querySelector(".project-picker-popup input.menu-search").value,
      labels: window.__menuSearchHarness.readLabels(),
    })`);
    assert.equal(afterSpace.value, "git ");
    assert.deepEqual(afterSpace.labels, ["GitNest"]);

    // 4) 非 searchLabelOnly 的模型菜单仍支持按 description / searchText 搜索
    const modelResult = await cdp.eval(`(() => {
      const { openPopup, closePopup, selectControl, setSelectOptions, stage } = window.__menuSearchHarness;
      closePopup(false, { immediate: true });
      const modelSelect = selectControl("model-select", "选择模型", [], "", "scheduled-select");
      modelSelect.searchMode = "on";
      modelSelect.selectSearchPlaceholder = "搜索模型";
      modelSelect.selectSearchLabel = "搜索模型";
      setSelectOptions(modelSelect, [
        { value: "m1", label: "GPT 5.4", description: "主力推理", searchText: "gpt-5.4-pro" },
        { value: "m2", label: "Claude Opus", description: "深度写作", searchText: "claude-opus-4-6" },
      ]);
      stage.append(modelSelect);
      openPopup(modelSelect);
      const input = document.querySelector(".ui-popup input.menu-search");
      input.focus();
      input.value = "5.4-pro";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return Array.from(document.querySelectorAll(".ui-popup .popup-list button .menu-item-name"), el => el.textContent);
    })()`);
    assert.deepEqual(modelResult, ["GPT 5.4"], "普通模型菜单仍应支持按 searchText 搜索");
    assert.deepEqual(cdp.exceptions, [], `页面运行期不得出现未捕获异常: ${cdp.exceptions.join("; ")}`);
  } finally {
    await cdp.close();
    try { chrome.kill(); } catch {}
    server.close();
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }
});
