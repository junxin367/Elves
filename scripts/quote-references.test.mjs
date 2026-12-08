// OPT-011 多源内容引用：纯逻辑单测 + 真实无头 Chromium 浏览器端到端验收测试。
// 覆盖 2026-12-08 用户拍板的全部 8 项硬性定稿口径：
// 1. 零私有 XML 标签纯净 Markdown（「引用在前、提问在后」、极短内联来源标头、自适应反引号围栏、0-based lineRange 脱壳）；
// 2. 外部上传附件（80x80/40x40 .composer-attachments）与引用胶囊栏（.composer-context-bar）物理分离，清空引用不误删附件；
// 3. 已发送气泡严格静态、彻底无展开效果、点击直接定位并脉冲高亮；历史行内编辑仅回填纯提问、顶部内嵌可移除胶囊条；
// 4. 允许空正文仅引用直接发送（方案 B），运行态切发送/排队、清空后恢复停止；上限 5 条 / 4,000 / 12,000 字；
// 5. 仅工作区内相对路径开放带路径与整文件引用，项目外路径自动降级纯文本无路径；PC 宽屏支持右侧只读子智能体划词引用到左侧主会话；
// 6. 手机端脱离文档流悬浮吸底条（z-index > 300），全屏文件/变更页点击引用后留页连续收集并提供一键返回会话；
// 7. 目标模式与斜杠命令禁止带引用；排队/定时消息带引用撤回无损还原纯提问与引用。

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnHidden } from "./hidden-process.mjs";
import {
  MAX_QUOTES, MAX_SINGLE_QUOTE_CHARS, MAX_TOTAL_QUOTE_CHARS,
  addQuoteToList, extractEditableQuotesFromItem, formatQuotesForCopy,
  normalizeQuoteInput, normalizeWorkspaceRelativePath, sameQuotesList,
  serializeQuotesPayload
} from "../assets/harness/features/quotes/model.js";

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

test("[OPT-011 单元测试] 数据模型：上限校验、隐私路径降级、引用在前纯净 Markdown 与行号区间脱壳", () => {
  // 1) 路径安全校验与项目外自动降级
  assert.equal(normalizeWorkspaceRelativePath("src/lib.rs"), "src/lib.rs");
  assert.equal(normalizeWorkspaceRelativePath("./a\\b/c.ts"), "a/b/c.ts");
  assert.equal(normalizeWorkspaceRelativePath("../secret.txt"), "");
  assert.equal(normalizeWorkspaceRelativePath("C:\\Windows\\System32\\hosts"), "");
  assert.equal(normalizeWorkspaceRelativePath("/etc/passwd"), "");
  assert.equal(normalizeWorkspaceRelativePath(".git/config"), "");

  const outsideFile = normalizeQuoteInput({
    kind: "file",
    path: "C:\\Users\\demo\\outside.rs",
    lineStart: 10,
    lineEnd: 12,
    text: "fn secret() {}"
  });
  assert.equal(outsideFile.kind, "code", "项目外文件划词必须降级为无路径代码片段");
  assert.equal(outsideFile.path, undefined, "项目外降级后绝不能携带本地绝对路径");
  assert.equal(normalizeQuoteInput({ kind: "workspaceFile", path: "../outside.rs" }), null, "项目外绝不允许整文件引用");

  // 2) 数量 / 单条 / 总长 / 去重上限校验
  let list = [];
  for (let i = 1; i <= MAX_QUOTES; i++) {
    const res = addQuoteToList(list, { kind: "message", role: "assistant", text: `要点 ${i}` });
    assert.equal(res.ok, true);
    list = res.quotes;
  }
  const dup = addQuoteToList(list, { kind: "message", role: "assistant", text: "要点 1" });
  assert.equal(dup.ok, false);
  assert.equal(dup.duplicate, true);
  const sixth = addQuoteToList(list, { kind: "message", role: "assistant", text: "第 6 条" });
  assert.equal(sixth.ok, false);
  assert.match(sixth.error, /最多引用 5 处/);

  const tooLongSingle = addQuoteToList([], { kind: "message", text: "a".repeat(MAX_SINGLE_QUOTE_CHARS + 1) });
  assert.equal(tooLongSingle.ok, false);
  assert.match(tooLongSingle.error, /4000/);

  let bigList = [];
  for (let i = 0; i < 3; i++) {
    const r = addQuoteToList(bigList, { kind: "message", text: `${i}` + "x".repeat(3999) });
    assert.equal(r.ok, true);
    bigList = r.quotes;
  }
  const overTotal = addQuoteToList(bigList, { kind: "message", text: "超总长" });
  assert.equal(overTotal.ok, false);
  assert.match(overTotal.error, new RegExp(String(MAX_TOTAL_QUOTE_CHARS)));

  // 3) 引用在前、提问在后纯净 Markdown 与自适应反引号围栏
  const quotes = [
    normalizeQuoteInput({ id: "q1", kind: "message", role: "assistant", text: "第一行\n第二行" }),
    normalizeQuoteInput({ id: "q2", kind: "file", path: "src/app.js", lineStart: 12, lineEnd: 14, language: "js", text: "const s = ```code```;" }),
    normalizeQuoteInput({ id: "q3", kind: "workspaceFile", path: "README.md", fileKind: "file" })
  ];
  const md = formatQuotesForCopy(quotes, "请结合以上内容修复");
  assert.ok(!md.includes("<quote"), "禁止注入私有 XML 标签");
  assert.ok(md.startsWith("> [AI] 第一行\n> 第二行"), "引用块必须排在最前并使用极短内联标签");
  assert.ok(md.includes("`src/app.js:L12-L14`\n````js\nconst s = ```code```;\n````"), "含三反引号代码必须自动升格四反引号围栏");
  assert.ok(md.includes("引用文件：`README.md`"));
  assert.ok(md.endsWith("\n\n请结合以上内容修复"), "用户提问必须在引用之后");

  // 4) 0-based lineRange 脱壳还原（含跳过尾部附加本地文件块）
  const lines = md.split("\n");
  const item = {
    type: "userMessage",
    text: `${md}\n\n附加的本地文件和文件夹：\n"demo.txt"`,
    quotePromptText: "请结合以上内容修复",
    quotedReferences: [
      { id: "q1", kind: "message", role: "assistant", preview: "第一行 第二行", lineRange: [0, 2] },
      { id: "q2", kind: "file", path: "src/app.js", lineStart: 12, lineEnd: 14, language: "js", preview: "const s", lineRange: [3, 7] },
      { id: "q3", kind: "workspaceFile", path: "README.md", fileKind: "file", preview: "README.md", lineRange: [8, 9] }
    ]
  };
  const restored = extractEditableQuotesFromItem(item, item.text);
  assert.equal(restored.length, 3);
  assert.equal(restored[0].text, "第一行\n第二行");
  assert.equal(restored[1].text, "const s = ```code```;");
  assert.equal(restored[2].kind, "workspaceFile");
  assert.equal(restored[2].path, "README.md");

  // 5) 序列化去重与一致性
  const serialized = serializeQuotesPayload(quotes);
  assert.equal(serialized.length, 3);
  assert.equal(serialized[0].preview, undefined, "发送给后端的 quotes 不应带前端预览冗余字段");
  assert.equal(sameQuotesList(quotes, restored), true, "脱壳还原后的引用列表应与原发送引用语义一致");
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

async function startHarnessStaticServer() {
  const server = http.createServer(async (req, res) => {
    const cleanUrl = (req.url || "/").split("?")[0];
    if (cleanUrl === "/__quote-fixture.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <div id="notice" hidden></div>
  <div class="workspace">
    <main class="conversation conversation-pane" data-pane-id="main-pane" data-thread-id="t-main">
      <div class="messages" id="main-messages"></div>
      <div class="composer-area">
        <form class="composer" id="main-composer">
          <div class="composer-input">
            <div class="composer-attachments" id="main-attachments"><figure class="composer-attachment-card"><img alt="x"></figure></div>
            <div class="composer-input-content">
              <div class="composer-context-bar" id="main-quotes" hidden></div>
              <div class="prompt-editor" id="main-prompt" contenteditable="true"></div>
            </div>
          </div>
          <div class="composer-toolbar">
            <button type="button" class="send-button" id="main-send" data-action="send"></button>
          </div>
        </form>
      </div>
    </main>
    <aside class="workspace-reader-view">
      <section class="conversation-pane conversation-pane--subagent" data-pane-id="subagent-pane" data-thread-id="t-sub">
        <div class="messages" id="sub-messages">
          <article class="message agent-message" data-item-id="sub-msg-1">
            <div class="markdown"><p>来自只读子智能体的关键排查结论</p></div>
          </article>
        </div>
      </section>
      <section class="session-tools-screen" id="mobile-file-screen" hidden>
        <div class="session-tools-detail session-files-content" data-quote-file-path="src/server.rs" data-quote-file-lang="rust" data-quote-file-outside="false">
          <div class="session-files-source">
            <div class="session-files-source-line" data-line="41"><span class="session-files-row-number">41</span><span class="session-files-code-line">pub fn handle_quote() {</span></div>
            <div class="session-files-source-line" data-line="42"><span class="session-files-row-number">42</span><span class="session-files-code-line">    println!("hello");</span></div>
          </div>
        </div>
      </section>
    </aside>
  </div>
</body>
</html>`);
      return;
    }
    const rel = cleanUrl.replace(/^\/+/, "");
    const filePath = path.join(assetRoot, rel);
    if (!filePath.startsWith(assetRoot) || !existsSync(filePath)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const content = await readFile(filePath);
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
    res.end(content);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test("[OPT-011 真实无头 Chromium 端到端验收] 划词工具条、弹性胶囊、静默禁止展开气泡、跨面板子智能体引用与手机全屏留页收集", async t => {
  const executable = await findChromiumExecutable();
  if (!executable) {
    t.skip("本机未检测到 Chromium/Edge，跳过浏览器端到端验收");
    return;
  }
  const { server, baseUrl } = await startHarnessStaticServer();
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "elves-opt011-cdp-"));
  const chrome = spawnHidden(executable, [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank"
  ], { stdio: ["ignore", "pipe", "pipe"] });

  let wsEndpoint = "";
  const deadline = Date.now() + 15000;
  let stderrBuf = "";
  chrome.stderr.on("data", chunk => {
    stderrBuf += String(chunk);
    const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (match) wsEndpoint = match[1];
  });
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
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280, height: 820, deviceScaleFactor: 1, mobile: false
    });
    await cdp.send("Page.navigate", { url: `${baseUrl}/__quote-fixture.html` });
    await new Promise(r => setTimeout(r, 400));

    // 1) 在浏览器加载真实 ES Module：验证跨面板（右侧只读子智能体 -> 左侧主会话）、胶囊预览、清空不删外部附件、静态禁止展开气泡与定位脉冲
    const pcResult = await cdp.eval(`(async () => {
      const model = await import("/features/quotes/model.js");
      const selection = await import("/features/quotes/selection.js");
      const render = await import("/features/quotes/render.js");
      const toolbar = await import("/features/quotes/toolbar.js");
      const registry = await import("/core/pane-registry.js");
      const coordinator = await import("/core/overlay-coordinator.js");
      const userContent = await import("/features/messages/user-content.js");
      const inputContent = await import("/features/composer/input-content.js");
      const transcriptEvents = await import("/features/conversation/transcript-events.js");
      const queueState = await import("/features/queue/state.js");

      // 回归 R1-22：mergeItemProjection 必须保留已有 quotedReferences / quotePromptText 不被后续无此字段事件抹除
      const prevUserItem = {
        id: "u-merge-1",
        type: "userMessage",
        content: [{ type: "text", text: "> [AI] 原文\\n\\n提问" }],
        quotedReferences: [{ id: "q1", kind: "message", role: "assistant", preview: "原文", lineRange: [0, 1] }],
        quotePromptText: "提问"
      };
      const nextBareItem = {
        id: "u-merge-1",
        type: "userMessage",
        content: [{ type: "text", text: "> [AI] 原文\\n\\n提问" }]
      };
      const mergedItem = transcriptEvents.mergeItemProjection(prevUserItem, nextBareItem);
      const mergePreservesQuotes = Array.isArray(mergedItem.quotedReferences)
        && mergedItem.quotedReferences.length === 1
        && mergedItem.quotePromptText === "提问";

      // 回归 R1-06：queuedEditFingerprint 必须将 quotes 变化纳入指纹计算
      const fpA = await queueState.queuedEditFingerprint("editQueued", {
        prompt: "说明", quotes: [{ kind: "message", text: "A" }]
      });
      const fpB = await queueState.queuedEditFingerprint("editQueued", {
        prompt: "说明", quotes: [{ kind: "message", text: "B" }]
      });
      const fingerprintTracksQuotes = fpA !== fpB;

      // 回归 R1-20：steeringUserMessage 的 input 字段与 CRLF+尾换行附件块脱壳
      const steerText = userContent.textContent({
        type: "steeringUserMessage",
        input: [{ type: "text", text: "> [AI] 引导引用\\n\\n继续执行" }]
      });
      const crlfRestored = model.extractEditableQuotesFromItem({
        type: "userMessage",
        quotedReferences: [{ id: "q-crlf", kind: "message", role: "assistant", preview: "a", lineRange: [0, 1] }]
      }, "> [AI] a\\r\\n\\r\\n提问\\r\\n\\r\\n附加的本地文件和文件夹：\\r\\n\\"demo.txt\\"\\r\\n");
      const steeringAndCrlfOk = steerText.includes("引导引用") && crlfRestored.length === 1 && crlfRestored[0].text === "a";

      // 场景 0：userDisplayContent / messageEditText / messageCopyText 解耦 + 草稿/排队撤回无损还原
      const sampleQuotes = [
        model.normalizeQuoteInput({ kind: "message", role: "assistant", text: "第一行\\n第二行" }),
        model.normalizeQuoteInput({ kind: "file", path: "src/app.js", lineStart: 12, lineEnd: 14, language: "js", text: "const x = 1;" })
      ];
      const assembledMd = model.formatQuotesForCopy(sampleQuotes, "请修复这里");
      const sampleItem = {
        type: "userMessage",
        text: assembledMd,
        quotePromptText: "请修复这里",
        quotedReferences: [
          { id: "q1", kind: "message", role: "assistant", preview: "第一行 第二行", lineRange: [0, 2] },
          { id: "q2", kind: "file", path: "src/app.js", lineStart: 12, lineEnd: 14, language: "js", preview: "const x = 1;", lineRange: [3, 7] }
        ]
      };
      const editText = userContent.messageEditText(sampleItem);
      const copyTextValue = userContent.messageCopyText(sampleItem);
      const ordinaryDraft = inputContent.composerInputContent({ text: "看看这里", skills: [], quotes: sampleQuotes }, { goalMode: false });
      const goalDraft = inputContent.composerInputContent({ text: "实现目标", skills: [], quotes: sampleQuotes }, { goalMode: true });
      const queuedRestored = inputContent.queuedMessageInputDraft({
        text: assembledMd,
        context: {
          prompt: assembledMd,
          skills: [],
          quotes: model.serializeQuotesPayload(sampleQuotes),
          composerDraft: { text: "请修复这里", skills: [], quotes: model.serializeQuotesPayload(sampleQuotes) }
        }
      });
      const contentCheckOk = editText === "请修复这里"
        && copyTextValue === assembledMd
        && ordinaryDraft.quotes.length === 2
        && goalDraft.quotes.length === 0
        && queuedRestored.text === "请修复这里"
        && queuedRestored.quotes.length === 2;

      const quotesBar = document.getElementById("main-quotes");
      const promptEl = document.getElementById("main-prompt");
      const messagesEl = document.getElementById("main-messages");
      const attachmentsEl = document.getElementById("main-attachments");

      const state = { quotedReferences: [] };
      const mainPane = {
        id: "main-pane",
        mode: "main",
        visible: true,
        disposed: false,
        threadId: "t-main",
        capabilities: { writable: true },
        root: document.querySelector('[data-pane-id="main-pane"]'),
        refs: { messages: messagesEl, prompt: promptEl },
        composer: {
          state,
          isComposerReady: () => true,
          focusAfterQuote: () => { promptEl.focus(); return true; },
          addQuote(raw) {
            const res = model.addQuoteToList(state.quotedReferences, raw);
            if (!res.ok) return res;
            state.quotedReferences = res.quotes;
            syncBar();
            return res;
          },
          removeQuote(q) {
            state.quotedReferences = state.quotedReferences.filter(x => x.id !== q.id);
            syncBar();
          },
          clearQuotes() {
            state.quotedReferences = [];
            syncBar();
          }
        }
      };
      const subPane = {
        id: "subagent-pane",
        mode: "subagent",
        visible: true,
        disposed: false,
        threadId: "t-sub",
        capabilities: { writable: false },
        root: document.querySelector('[data-pane-id="subagent-pane"]'),
        refs: { messages: document.getElementById("sub-messages") },
        composer: null
      };
      function syncBar() {
        render.renderComposerQuotesBar(quotesBar, state.quotedReferences, {
          ownerPaneId: mainPane.id,
          pane: mainPane,
          onRemove: q => mainPane.composer.removeQuote(q),
          onClearAll: () => mainPane.composer.clearQuotes()
        });
      }
      registry.registerMainConversationPane(mainPane);
      registry.registerConversationPane(subPane);
      toolbar.installQuoteSelectionController();

      // 渲染一条历史 AI 回复供后续气泡点击定位
      const aiArticle = document.createElement("article");
      aiArticle.className = "message agent-message";
      aiArticle.dataset.itemId = "ai-msg-1";
      aiArticle.innerHTML = '<div class="markdown"><p>主会话 AI 原文内容用于定位验证</p></div>';
      messagesEl.append(aiArticle);

      // 场景 A：PC 宽屏从右侧只读子智能体划词，浮动工具条出现并引用到左侧主会话
      const subTextNode = document.querySelector('#sub-messages p').firstChild;
      const range = document.createRange();
      range.setStart(subTextNode, 0);
      range.setEnd(subTextNode, subTextNode.textContent.length);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
      await new Promise(r => setTimeout(r, 60));

      const toolbarEl = document.querySelector(".quote-selection-toolbar");
      const toolbarVisible = Boolean(toolbarEl && !toolbarEl.hidden);
      // 验证选区右键菜单提供「引用到输入框」且不破坏当前选区
      const ctxAction = toolbar.resolveContextMenuQuoteAction();
      const ctxHasQuote = Boolean(ctxAction && ctxAction.label === "引用到输入框");
      toolbarEl?.querySelector(".quote-toolbar-btn.is-primary")?.click();
      await new Promise(r => setTimeout(r, 40));

      // 再加第二条主会话引用以出现「清空引用」
      mainPane.composer.addQuote({ kind: "message", role: "assistant", sourceMessageId: "ai-msg-1", sourceThreadId: "t-main", text: "主会话 AI 原文内容" });

      const pillCountAfterAdd = quotesBar.querySelectorAll(".quote-pill").length;
      const hasClearAll = Boolean(quotesBar.querySelector(".quote-clear-all"));

      // 点击第一条胶囊打开预览 Popover，并验证：
      // 1) 头部样式类对齐（R1-24）；
      // 2) 重复 syncBar()（模拟运行态 updateComposer）原位复用胶囊 DOM、不破坏再次点击 toggle 关闭（R2-09）；
      // 3) 切入审批紧凑态 compactSummary=true 时自动关闭 Popover 不悬空（R2-09）；
      // 4) 外部点击经 coordinator 关闭（R1-19）。
      const firstPillBtn = quotesBar.querySelector(".quote-pill-main");
      firstPillBtn?.click();
      await new Promise(r => setTimeout(r, 40));
      syncBar();
      const pillReusedOnSync = quotesBar.querySelector(".quote-pill-main") === firstPillBtn;
      const popoverNode = document.querySelector(".quote-preview-popover");
      const popoverOpen = Boolean(popoverNode);
      const popoverHeaderNode = popoverNode?.querySelector(".quote-preview-header");
      const popoverHeaderDisplay = popoverHeaderNode ? getComputedStyle(popoverHeaderNode).display : "";
      // 再次点击同一胶囊切换关闭
      firstPillBtn?.click();
      await new Promise(r => setTimeout(r, 150));
      const popoverToggledClosed = !document.querySelector(".quote-preview-popover");
      // 重新打开后切入 compactSummary 自动关闭
      firstPillBtn?.click();
      await new Promise(r => setTimeout(r, 40));
      render.renderComposerQuotesBar(quotesBar, state.quotedReferences, {
        compactSummary: true,
        ownerPaneId: mainPane.id,
        pane: mainPane
      });
      const popoverClosedOnCompact = !document.querySelector(".quote-preview-popover");
      syncBar();
      // 重新打开后验证外部点击关闭
      quotesBar.querySelector(".quote-pill-main")?.click();
      await new Promise(r => setTimeout(r, 40));
      const outsideEvent = { target: document.body, composedPath: () => [document.body] };
      coordinator.dismissOverlaysOutside(outsideEvent, { kinds: ["quote-preview"] });
      await new Promise(r => setTimeout(r, 150));
      const popoverClosedOutside = !document.querySelector(".quote-preview-popover");
      render.closeQuotePreviewPopover({ immediate: true });

      // 点击「清空引用」，校验外部 .composer-attachments 完好无损
      quotesBar.querySelector(".quote-clear-all")?.click();
      const attachmentsIntact = attachmentsEl.querySelectorAll(".composer-attachment-card").length === 1;
      const quotesCleared = quotesBar.hidden && state.quotedReferences.length === 0;

      // 场景 B：已发送气泡单条与多条引用条——严格静态无展开效果、点击直接定位并触发脉冲高亮
      const singleBar = render.renderMessageQuotesBar({
        quotedReferences: [{ id: "m1", kind: "message", role: "assistant", sourceMessageId: "ai-msg-1", sourceThreadId: "t-main", preview: "主会话 AI 原文内容" }]
      }, { pane: mainPane });
      const multiBar = render.renderMessageQuotesBar({
        quotedReferences: [
          { id: "m2", kind: "file", path: "src/server.rs", lineStart: 41, lineEnd: 42, preview: "pub fn handle_quote()" },
          { id: "m3", kind: "workspaceFile", path: "README.md", fileKind: "file", preview: "README.md" }
        ]
      }, { pane: mainPane });
      messagesEl.append(singleBar, multiBar);

      const hasAnyExpandControl = Boolean(
        singleBar.querySelector("details, summary, [aria-expanded], .quote-expand")
        || multiBar.querySelector("details, summary, [aria-expanded], .quote-expand")
      );
      singleBar.querySelector(".message-quote-line")?.click();
      await new Promise(r => setTimeout(r, 60));
      const locatedPulsed = aiArticle.classList.contains("quote-locate-pulse");

      // 场景 C：项目外文件划词降级为无路径代码片段 & 大文件非首段（无 data-line）不输出伪绝对行号
      const outsideWrap = document.createElement("div");
      outsideWrap.className = "session-tools-detail session-files-content";
      outsideWrap.dataset.quoteFilePath = "C:\\\\Windows\\\\System32\\\\drivers\\\\etc\\\\hosts";
      outsideWrap.dataset.quoteFileOutside = "true";
      outsideWrap.dataset.quoteFileLang = "text";
      outsideWrap.innerHTML = '<div class="session-files-source"><div class="session-files-source-line"><span class="session-files-code-line">127.0.0.1 localhost</span></div></div>';
      document.body.append(outsideWrap);
      const outText = outsideWrap.querySelector(".session-files-code-line").firstChild;
      const outRange = document.createRange();
      outRange.setStart(outText, 0);
      outRange.setEnd(outText, outText.textContent.length);
      sel.removeAllRanges();
      sel.addRange(outRange);
      const outsideCandidate = selection.extractSelectionQuote();
      outsideWrap.remove();
      const outsideSafe = Boolean(outsideCandidate?.quote && outsideCandidate.quote.kind === "code" && !outsideCandidate.quote.path && !outsideCandidate.quote.lineStart);

      // 场景 D（R1-17 + R2-07 + R2-14）：真实 renderTurnErrorNotice 挂载锚点、跨文档分节合并标题、经真实 markdown()+DOMPurify 清洗保留 data-code-lang
      const turnErrorMod = await import("/features/conversation/turn-error.js");
      const mdMod = await import("/markdown.js");
      const errNotice = turnErrorMod.renderTurnErrorNotice({ message: "上游返回 HTTP 502 Bad Gateway", statusCode: 502 }, {
        itemId: "turn-error:turn-42"
      });
      messagesEl.append(errNotice);
      const errText = errNotice.querySelector(".turn-error-text").lastChild;
      const errRange = document.createRange();
      errRange.setStart(errText, 0);
      errRange.setEnd(errText, errText.textContent.length);
      sel.removeAllRanges();
      sel.addRange(errRange);
      const errCandidate = selection.extractSelectionQuote();
      const errorQuoteOk = Boolean(errCandidate?.quote?.role === "error" && errCandidate?.quote?.sourceMessageId === "turn-error:turn-42");
      errNotice.remove();

      const docWrap = document.createElement("div");
      docWrap.className = "session-files-content";
      docWrap.dataset.quoteFilePath = "docs/manual.pdf";
      docWrap.dataset.quoteFileOutside = "false";
      docWrap.innerHTML = '<section class="session-files-document-section" data-section-title="第 1 页"><p>第一页末尾</p></section>'
        + '<section class="session-files-document-section" data-section-title="第 2 页"><p>第二页开头</p></section>';
      document.body.append(docWrap);
      const d1 = docWrap.querySelectorAll("p")[0].firstChild;
      const d2 = docWrap.querySelectorAll("p")[1].firstChild;
      const docRange = document.createRange();
      docRange.setStart(d1, 0);
      docRange.setEnd(d2, d2.textContent.length);
      sel.removeAllRanges();
      sel.addRange(docRange);
      const docCandidate = selection.extractSelectionQuote();
      const crossSectionDocOk = Boolean(docCandidate?.quote?.kind === "doc" && docCandidate?.quote?.location === "第 1 页 – 第 2 页");
      docWrap.remove();

      // 真实经 markdown() + DOMPurify 渲染代码块（R2-07 回归：绝不绕过 DOMPurify）
      if (!mdMod.isMarkdownRendererReady()) {
        const mdReady = new Promise(resolve => window.addEventListener("elves-markdown-ready", resolve, { once: true }));
        mdMod.markdown("init");
        await mdReady;
      }
      const codeArticle = document.createElement("article");
      codeArticle.className = "message agent-message";
      codeArticle.dataset.itemId = "code-msg-1";
      const mdBody = document.createElement("div");
      mdBody.className = "markdown";
      const fence = String.fromCharCode(96).repeat(3);
      mdBody.innerHTML = mdMod.markdown(fence + "rust\\nfn run() {}\\n" + fence);
      codeArticle.append(mdBody);
      messagesEl.append(codeArticle);
      const codeNode = codeArticle.querySelector("pre > code").firstChild;
      const codeRange = document.createRange();
      codeRange.setStart(codeNode, 0);
      codeRange.setEnd(codeNode, codeNode.textContent.length);
      sel.removeAllRanges();
      sel.addRange(codeRange);
      const codeCandidate = selection.extractSelectionQuote();
      const codeLangOk = Boolean(codeCandidate?.quote?.kind === "code" && codeCandidate?.quote?.language === "rust");
      const maliciousWrap = document.createElement("div");
      maliciousWrap.innerHTML = mdMod.markdown(fence + "rust;alert(1)\\nfn x() {}\\n" + fence);
      const maliciousLangStripped = !maliciousWrap.querySelector("[data-code-lang]");
      codeArticle.remove();

      // 场景 E（R3 架构收口回归）：路径安全对齐、Git 子目录/软链接/UNC 单源去重、同面板双容器 Popover 隔离、折叠活动组 manualOpen 同步与隐藏面板拒静默
      const badRelRejected = [
        "./C:/Users/victim/.ssh/id_rsa",
        "FILE:///etc/passwd",
        ".git./config",
        "src/foo:ads"
      ].every(p => model.normalizeWorkspaceRelativePath(p) === "");
      const subdirQuote = [{ kind: "workspaceFile", path: "packages/app/src/index.ts" }];
      const symlinkQuote = [{ kind: "workspaceFile", path: "src/alias.rs", resolvedPath: "E:\\\\repo\\\\real\\\\impl.rs" }];
      const repoInputFilesQuote = [{ kind: "workspaceFile", path: "tests/input-files/case1.json", resolvedPath: "E:\\\\repo\\\\tests\\\\input-files\\\\case1.json" }];
      const resolvedReadmeQuote = [{ kind: "workspaceFile", path: "README.md", resolvedPath: "E:\\\\projects\\\\app\\\\README.md" }];
      const legacyReadmeQuote = [{ kind: "workspaceFile", path: "README.md" }];
      const mentionDedupOk = model.isMentionOwnedByWorkspaceQuotes("E:\\\\repo\\\\packages\\\\app\\\\src\\\\index.ts", subdirQuote, "E:\\\\repo\\\\packages\\\\app")
        && model.isMentionOwnedByWorkspaceQuotes("\\\\\\\\?\\\\UNC\\\\wsl.localhost\\\\Ubuntu\\\\repo\\\\packages\\\\app\\\\src\\\\index.ts", subdirQuote, "//wsl.localhost/Ubuntu/repo/packages/app")
        && model.isMentionOwnedByWorkspaceQuotes("E:/repo/real/impl.rs", symlinkQuote, "E:/repo")
        && model.isMentionOwnedByWorkspaceQuotes("E:/repo/tests/input-files/case1.json", repoInputFilesQuote, "E:/repo")
        && !model.isMentionOwnedByWorkspaceQuotes("E:\\\\projects\\\\README.md", resolvedReadmeQuote, "E:\\\\projects\\\\app")
        && !model.isMentionOwnedByWorkspaceQuotes("C:\\\\Users\\\\u\\\\AppData\\\\remote-input-files\\\\dev1\\\\b1\\\\0\\\\README.md", legacyReadmeQuote, "")
        && !model.isMentionOwnedByWorkspaceQuotes("C:\\\\Users\\\\u\\\\AppData\\\\staged-input-files\\\\index.ts", subdirQuote, "E:\\\\repo\\\\packages\\\\app");

      // R3-C01 + C-02 + C-03 + C-05：同面板双容器隔离、打开后键盘焦点落入 Popover 内、window.resize 零 TypeError、切入 disabled 立即关闭 Popover
      const inlineBar = document.createElement("div");
      inlineBar.className = "composer-context-bar message-editor-quotes";
      quotesBar.after(inlineBar);
      const inlineQuotes = [model.normalizeQuoteInput({ id: "inline-q1", kind: "message", role: "assistant", text: "行内编辑引用" })];
      render.renderComposerQuotesBar(inlineBar, inlineQuotes, { ownerPaneId: "main", pane: mainPane, onRemove: () => {} });
      inlineBar.querySelector(".quote-pill-main")?.click();
      await new Promise(r => setTimeout(r, 30));
      const focusInsidePopover = Boolean(document.querySelector(".quote-preview-popover")?.contains(document.activeElement));
      // 触发 window.resize 必须零异常且 Popover 维持打开
      window.dispatchEvent(new Event("resize"));
      await new Promise(r => setTimeout(r, 40));
      const resizeNoCrashAndAlive = Boolean(document.querySelector(".quote-preview-popover"));
      render.renderComposerQuotesBar(quotesBar, [], { ownerPaneId: "main", pane: mainPane });
      const inlinePopoverSurvivedMainRefresh = Boolean(document.querySelector(".quote-preview-popover"));
      render.renderComposerQuotesBar(inlineBar, inlineQuotes, { disabled: true, ownerPaneId: "main", pane: mainPane, onRemove: () => {} });
      const popoverClosedOnDisabled = !document.querySelector(".quote-preview-popover");
      render.closeQuotePreviewPopover({ immediate: true, container: inlineBar });
      inlineBar.remove();

      // R3-B01 + B-01 回归：定位折叠态残留节点置 manualOpen=true；定位同轮普通可见消息绝不误展上方无关折叠活动组
      const collapsedDetails = document.createElement("details");
      collapsedDetails.className = "activity-group collapsible";
      collapsedDetails.dataset.activityKey = "turn-act:1";
      collapsedDetails.open = false;
      const collapsedBody = document.createElement("div");
      collapsedBody.className = "activity-body";
      const foldedItem = document.createElement("article");
      foldedItem.className = "message agent-message commentary";
      foldedItem.dataset.itemId = "folded-commentary-1";
      foldedItem.textContent = "折叠态残留 commentary";
      collapsedBody.append(foldedItem);
      collapsedDetails.append(collapsedBody);
      messagesEl.append(collapsedDetails);
      const unrelatedDetails = document.createElement("details");
      unrelatedDetails.className = "activity-group collapsible";
      unrelatedDetails.dataset.activityKey = "turn-act:unrelated";
      unrelatedDetails.open = false;
      messagesEl.append(unrelatedDetails);
      const actRecord = { node: collapsedDetails, body: collapsedBody, manualOpen: false, work: [{ id: "folded-commentary-1" }], turn: { items: [{ id: "folded-commentary-1" }, { id: "ai-msg-1" }] }, scheduleRender: () => {} };
      const unrelatedAct = { node: unrelatedDetails, body: document.createElement("div"), manualOpen: false, work: [{ id: "tool-other-1" }], turn: { items: [{ id: "tool-other-1" }, { id: "ai-msg-1" }] }, scheduleRender: () => {} };
      mainPane.state = { renderedActivities: new Map([["turn-act:1", actRecord], ["turn-act:unrelated", unrelatedAct]]) };
      await render.locateQuoteTarget({ kind: "message", sourceMessageId: "ai-msg-1", sourceThreadId: "t-main" }, { pane: mainPane });
      const unrelatedActivityStayedClosed = unrelatedAct.manualOpen === false && unrelatedDetails.open === false && actRecord.manualOpen === false;
      const locatedFolded = await render.locateQuoteTarget({ kind: "message", sourceMessageId: "folded-commentary-1", sourceThreadId: "t-main" }, { pane: mainPane });
      const foldedActivityKeptOpen = locatedFolded === true && actRecord.manualOpen === true && collapsedDetails.open === true && unrelatedDetails.open === false;
      collapsedDetails.remove();
      unrelatedDetails.remove();
      mainPane.state = {};

      // B-04 回归：源码第 41 行三击导致 endOffset === 0 落入第 42 行起点（中间夹 user-select:none 行号）时，行号必须归一化为 L41-L41
      const screenEl = document.getElementById("mobile-file-screen");
      const prevScreenHidden = screenEl.hidden;
      screenEl.hidden = false;
      const tripleStart = screenEl.querySelector('[data-line="41"] .session-files-code-line').firstChild;
      const tripleNext = screenEl.querySelector('[data-line="42"] .session-files-code-line').firstChild;
      const tripleRange = document.createRange();
      tripleRange.setStart(tripleStart, 0);
      tripleRange.setEnd(tripleNext, 0);
      sel.removeAllRanges();
      sel.addRange(tripleRange);
      const tripleCandidate = selection.extractSelectionQuote();
      const tripleClickLineExact = Boolean(tripleCandidate?.quote?.lineStart === 41 && tripleCandidate?.quote?.lineEnd === 41);
      sel.removeAllRanges();
      screenEl.hidden = prevScreenHidden;

      // B-04 回归扩展：多行源码带 user-select:none 行号在 endOffset===0 时必须保留换行且绝不混入行号；
      // 带 <br> 的用户消息三击跨过折叠 <details> 与 [hidden] 横幅落入下条消息起点时必须保留换行且不混入折叠残留文字
      const multiCodeWrap = document.createElement("div");
      multiCodeWrap.className = "session-files-content";
      multiCodeWrap.dataset.quoteFilePath = "src/demo.rs";
      multiCodeWrap.dataset.quoteFileOutside = "false";
      multiCodeWrap.dataset.quoteFileLang = "rust";
      multiCodeWrap.innerHTML = '<div class="session-files-source">'
        + '<div class="session-files-source-line" data-line="41"><span class="session-tools-line-number" style="user-select:none">41</span><span class="session-files-code-line">fn a() {</span></div>'
        + '<div class="session-files-source-line" data-line="42"><span class="session-tools-line-number" style="user-select:none">42</span><span class="session-files-code-line">  return 1;</span></div>'
        + '<div class="session-files-source-line" data-line="43"><span class="session-tools-line-number" style="user-select:none">43</span><span class="session-files-code-line">}</span></div>'
        + '</div>';
      document.body.append(multiCodeWrap);
      const ml41 = multiCodeWrap.querySelector('[data-line="41"] .session-files-code-line').firstChild;
      const ml43 = multiCodeWrap.querySelector('[data-line="43"] .session-files-code-line').firstChild;
      const mlRange = document.createRange();
      mlRange.setStart(ml41, 0);
      mlRange.setEnd(ml43, 0);
      sel.removeAllRanges();
      sel.addRange(mlRange);
      const mlCandidate = selection.extractSelectionQuote();
      const multiLineSourceClean = Boolean(
        mlCandidate?.quote?.lineStart === 41 && mlCandidate?.quote?.lineEnd === 42
        && mlCandidate?.quote?.text.includes("\\n")
        && !mlCandidate?.quote?.text.includes("42")
      );
      sel.removeAllRanges();
      multiCodeWrap.remove();

      const uMsg = document.createElement("article");
      uMsg.className = "message user-message";
      uMsg.dataset.itemId = "u-triple-1";
      uMsg.innerHTML = '<div class="user-bubble"><p>三击第一行<br>三击第二行</p></div>';
      const closedAct = document.createElement("details");
      closedAct.className = "activity-group collapsible";
      closedAct.open = false;
      closedAct.innerHTML = '<summary class="activity-summary">用时 2 秒</summary><div class="activity-body"><article class="message agent-message commentary">折叠残留幽灵文字</article></div>';
      const hiddenBanner = document.createElement("div");
      hiddenBanner.className = "side-thread-expired-banner";
      hiddenBanner.hidden = true;
      hiddenBanner.textContent = "隐藏横幅文字";
      const nextMsg = document.createElement("article");
      nextMsg.className = "message agent-message";
      nextMsg.dataset.itemId = "a-triple-2";
      nextMsg.innerHTML = '<div class="markdown"><p>下条消息开头</p></div>';
      messagesEl.append(uMsg, closedAct, hiddenBanner, nextMsg);
      const uTripleRange = document.createRange();
      uTripleRange.setStart(uMsg.querySelector("p").firstChild, 0);
      uTripleRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(uTripleRange);
      const uTripleCandidate = selection.extractSelectionQuote();
      const tripleAcrossClosedDetailsOk = Boolean(
        uTripleCandidate?.quote?.sourceMessageId === "u-triple-1"
        && uTripleCandidate?.quote?.text === "三击第一行\\n三击第二行"
        && !String(uTripleCandidate?.quote?.text || "").includes("折叠残留幽灵文字")
        && multiLineSourceClean
      );

      // B3-1 回归：Element startContainer（startOffset > 0 及 startOffset === childNodes.length）跨折叠 <details> 绝不吞入未选中前置内容
      uMsg.innerHTML = '<div class="user-bubble"><p id="b3-p1">未选中第一段</p><p id="b3-p2">选中第二段</p></div>';
      const b3Bubble = uMsg.querySelector(".user-bubble");
      const b3P1 = uMsg.querySelector("#b3-p1");
      const b3Range1 = document.createRange();
      b3Range1.setStart(b3Bubble, 1);
      b3Range1.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(b3Range1);
      const b3ElOffsetText = selection.extractSelectionQuote()?.quote?.text || "";
      const b3Range2 = document.createRange();
      b3Range2.setStart(b3P1, b3P1.childNodes.length);
      b3Range2.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(b3Range2);
      const b3ElEndOffsetText = selection.extractSelectionQuote()?.quote?.text || "";
      uMsg.innerHTML = '<div class="user-bubble"><p id="b3-br">第一行<br>第二行</p></div>';
      const b3BrP = uMsg.querySelector("#b3-br");
      const b3Range3 = document.createRange();
      b3Range3.setStart(b3BrP, 2);
      b3Range3.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(b3Range3);
      const b3BrOffsetText = selection.extractSelectionQuote()?.quote?.text || "";
      const b3ElementStartOffsetOk = b3ElOffsetText === "选中第二段"
        && b3ElEndOffsetText === "选中第二段"
        && b3BrOffsetText === "第二行";

      // B3-2 回归：Element startContainer 内仅有被忽略节点跨折叠 <details> 时必须阻断返回 null，绝不越界吞入下条消息
      uMsg.innerHTML = '<div class="user-bubble"><p id="b3-ok">第一段</p><p id="b3-ignored"><span aria-hidden="true">•</span></p></div>';
      const b3IgnoredRange = document.createRange();
      b3IgnoredRange.setStart(uMsg.querySelector("#b3-ignored"), 0);
      b3IgnoredRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(b3IgnoredRange);
      const b3IgnoredBlocked = selection.extractSelectionQuote() === null;

      // B3-3 回归：文本节点末尾（startOffset === length）拖过被忽略节点与折叠 <details> 时必须返回 null，绝不回退泄露 rawText
      uMsg.innerHTML = '<div class="user-bubble"><p>用户消息<span aria-hidden="true">★</span></p></div>';
      const b3TailText = uMsg.querySelector("p").firstChild;
      const b3TailRange = document.createRange();
      b3TailRange.setStart(b3TailText, b3TailText.textContent.length);
      b3TailRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(b3TailRange);
      const b3EmptyClipBlocked = selection.extractSelectionQuote() === null;

      // B3-4 回归：真实 markdown() 渲染的表格/嵌套块单元格/列表/引用块/行内标签紧跟折叠 <details> 触发裁剪时，必须完整保留 \\t、单 \\n 与行内空格
      const mdMsg = document.createElement("article");
      mdMsg.className = "message agent-message";
      mdMsg.dataset.itemId = "a-md-b3";
      const mdContainer = document.createElement("div");
      mdContainer.className = "markdown";
      mdMsg.append(mdContainer);
      uMsg.before(mdMsg);
      uMsg.remove();

      mdContainer.innerHTML = mdMod.markdown("| 列A | 列B |\\n| --- | --- |\\n| 值1 | 值2 |");
      const tblRange = document.createRange();
      tblRange.setStart(mdContainer.querySelector("th").firstChild, 0);
      tblRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(tblRange);
      const b3TableText = selection.extractSelectionQuote()?.quote?.text || "";

      mdContainer.innerHTML = "<table><tbody><tr><td><div>A</div><div>B</div></td><td><div>C</div></td></tr></tbody></table>";
      const nestedTblRange = document.createRange();
      nestedTblRange.setStart(mdContainer.querySelector("td div").firstChild, 0);
      nestedTblRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(nestedTblRange);
      const b3NestedTableText = selection.extractSelectionQuote()?.quote?.text || "";

      mdContainer.innerHTML = mdMod.markdown("- 第一项\\n- 第二项");
      const listRange = document.createRange();
      listRange.setStart(mdContainer.querySelector("li").firstChild, 0);
      listRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(listRange);
      const b3ListText = selection.extractSelectionQuote()?.quote?.text || "";

      mdContainer.innerHTML = mdMod.markdown("> 引用一\\n> 引用二\\n\\n普通段落");
      const bqSoftRange = document.createRange();
      bqSoftRange.setStart(mdContainer.querySelector("blockquote p").firstChild, 0);
      bqSoftRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(bqSoftRange);
      const b3BlockquoteSoftText = selection.extractSelectionQuote()?.quote?.text || "";

      mdContainer.innerHTML = mdMod.markdown("> 引用一\\n>\\n> 引用二\\n\\n普通段落");
      const bqParaRange = document.createRange();
      bqParaRange.setStart(mdContainer.querySelector("blockquote p").firstChild, 0);
      bqParaRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(bqParaRange);
      const b3BlockquoteParaText = selection.extractSelectionQuote()?.quote?.text || "";

      const bt = String.fromCharCode(96);
      mdContainer.innerHTML = mdMod.markdown("请查看 " + bt + "foo()" + bt + " 和 **bar** 逻辑");
      const inlineRange = document.createRange();
      inlineRange.setStart(mdContainer.querySelector("p").firstChild, 0);
      inlineRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(inlineRange);
      const b3InlineText = selection.extractSelectionQuote()?.quote?.text || "";

      const b3MarkdownClipOk = b3TableText === "列A\\t列B\\n值1\\t值2"
        && b3NestedTableText === "A\\nB\\tC"
        && b3ListText === "第一项\\n第二项"
        && b3BlockquoteSoftText === "引用一 引用二\\n普通段落"
        && b3BlockquoteParaText === "引用一\\n引用二\\n普通段落"
        && b3InlineText === "请查看 foo() 和 bar 逻辑";

      sel.removeAllRanges();
      mdMsg.remove(); closedAct.remove(); hiddenBanner.remove(); nextMsg.remove();

      // R3-B02：隐藏态侧边面板无法激活恢复可见时，locateQuoteTarget 必须返回 false 而不对不可见 DOM 静默返回 true
      const hiddenPaneEl = document.createElement("div");
      hiddenPaneEl.hidden = true;
      const hiddenMsg = document.createElement("article");
      hiddenMsg.dataset.itemId = "hidden-side-msg-1";
      hiddenPaneEl.append(hiddenMsg);
      document.body.append(hiddenPaneEl);
      const hiddenPane = { id: "side-hidden-r3", mode: "side", threadId: "t-hidden-r3", root: hiddenPaneEl, visible: false, disposed: false };
      registry.registerConversationPane(hiddenPane);
      const hiddenLocateResult = await render.locateQuoteTarget({ kind: "message", sourceMessageId: "hidden-side-msg-1", sourceThreadId: "t-hidden-r3" }, { pane: mainPane });
      registry.unregisterConversationPane("side-hidden-r3");
      hiddenPaneEl.remove();

      return {
        contentCheckOk,
        mergePreservesQuotes,
        fingerprintTracksQuotes,
        steeringAndCrlfOk,
        toolbarVisible,
        ctxHasQuote,
        outsideSafe,
        errorQuoteOk,
        crossSectionDocOk,
        codeLangOk,
        maliciousLangStripped,
        badRelRejected,
        mentionDedupOk,
        focusInsidePopover,
        resizeNoCrashAndAlive,
        inlinePopoverSurvivedMainRefresh,
        popoverClosedOnDisabled,
        unrelatedActivityStayedClosed,
        foldedActivityKeptOpen,
        tripleClickLineExact,
        tripleAcrossClosedDetailsOk,
        b3ElementStartOffsetOk,
        b3IgnoredBlocked,
        b3EmptyClipBlocked,
        b3MarkdownClipOk,
        b3Debug: { b3ElOffsetText, b3ElEndOffsetText, b3BrOffsetText, b3TableText, b3NestedTableText, b3ListText, b3BlockquoteSoftText, b3BlockquoteParaText, b3InlineText },
        hiddenLocateResult,
        pillCountAfterAdd,
        hasClearAll,
        pillReusedOnSync,
        popoverOpen,
        popoverHeaderDisplay,
        popoverToggledClosed,
        popoverClosedOnCompact,
        popoverClosedOutside,
        attachmentsIntact,
        quotesCleared,
        singleLineCount: singleBar.querySelectorAll(".message-quote-line").length,
        multiChipCount: multiBar.querySelectorAll(".message-quote-chip").length,
        hasAnyExpandControl,
        locatedPulsed
      };
    })()`);

    assert.equal(pcResult.contentCheckOk, true, "userDisplayContent / messageEditText / messageCopyText 解耦及排队撤回草稿无损还原必须全部通过");
    assert.equal(pcResult.mergePreservesQuotes, true, "mergeItemProjection 必须保留既有 quotedReferences / quotePromptText");
    assert.equal(pcResult.fingerprintTracksQuotes, true, "queuedEditFingerprint 必须感知 quotes 变化");
    assert.equal(pcResult.steeringAndCrlfOk, true, "steeringUserMessage 的 input 提取与 CRLF 附件脱壳必须正确");
    assert.equal(pcResult.toolbarVisible, true, "PC 划词后应弹出浮动工具条");
    assert.equal(pcResult.ctxHasQuote, true, "选区右键菜单应提供「引用到输入框」入口");
    assert.equal(pcResult.outsideSafe, true, "项目外文件且无绝对行号时必须降级为无路径、无伪行号代码片段");
    assert.equal(pcResult.errorQuoteOk, true, "真实 renderTurnErrorNotice 错误详情划词应识别 role='error' 与稳定 itemId 锚点");
    assert.equal(pcResult.crossSectionDocOk, true, "跨文档/PDF 分节选区应合并起止分节标题");
    assert.equal(pcResult.codeLangOk, true, "经真实 markdown()+DOMPurify 渲染的代码块划词必须保留并提取 data-code-lang='rust'");
    assert.equal(pcResult.maliciousLangStripped, true, "非白名单恶意 data-code-lang 必须被 DOMPurify 拦截");
    assert.equal(pcResult.badRelRejected, true, "前端路径校验必须与后端一致拒绝 ./C:/、FILE:、.git. 与 NTFS ADS");
    assert.equal(pcResult.mentionDedupOk, true, "共享 mention 去重单源必须支持 Git 子目录、软链接 resolvedPath、WSL UNC 且绝不误删暂存上传附件");
    assert.equal(pcResult.focusInsidePopover, true, "打开预览 Popover 后焦点必须进入弹窗内部，确保键盘 Tab 可达");
    assert.equal(pcResult.resizeNoCrashAndAlive, true, "预览 Popover 打开期间触发 window.resize 必须零 TypeError 异常且维持打开");
    assert.equal(pcResult.inlinePopoverSurvivedMainRefresh, true, "主编辑框空重绘绝不能误杀同面板行内编辑器的引用预览 Popover");
    assert.equal(pcResult.popoverClosedOnDisabled, true, "胶囊栏切入 disabled 态时必须立即关闭归属预览 Popover");
    assert.equal(pcResult.unrelatedActivityStayedClosed, true, "定位普通可见消息绝不能误展开同轮无关折叠活动组");
    assert.equal(pcResult.foldedActivityKeptOpen, true, "定位折叠态残留活动组节点必须同步置 activity.manualOpen=true 防止下帧自动合拢");
    assert.equal(pcResult.tripleClickLineExact, true, "三击整行 endOffset===0 落入下一行起点时必须归一化不产生 +1 行号偏差");
    assert.equal(pcResult.tripleAcrossClosedDetailsOk, true, "三击用户消息末段跨过折叠 <details> 与 [hidden] 横幅落入下条消息起点时必须准确提取纯正文且不混入折叠残留文字");
    assert.equal(pcResult.b3ElementStartOffsetOk, true, `Element startContainer 偏移跨折叠 <details> 绝不能吞入前置未选中内容: ${JSON.stringify(pcResult.b3Debug)}`);
    assert.equal(pcResult.b3IgnoredBlocked, true, "Element startContainer 仅含被忽略节点跨折叠 <details> 时必须阻断返回 null");
    assert.equal(pcResult.b3EmptyClipBlocked, true, "文本节点末尾拖过被忽略节点与折叠 <details> 裁剪为空时必须返回 null 绝不回退 rawText");
    assert.equal(pcResult.b3MarkdownClipOk, true, `真实 markdown() 表格/嵌套块单元格/列表/引用块/行内标签裁剪必须完整保留制表符与单换行: ${JSON.stringify(pcResult.b3Debug)}`);
    assert.equal(pcResult.hiddenLocateResult, false, "隐藏态面板无法恢复可见时不得静默返回 true");
    assert.equal(pcResult.pillCountAfterAdd, 2, "跨面板只读子智能体划词应引用到左侧主会话，且可累计多条");
    assert.equal(pcResult.hasClearAll, true, "2 条及以上引用应显示清空引用按钮");
    assert.equal(pcResult.pillReusedOnSync, true, "引用内容未变时重复渲染必须原位复用胶囊节点保护焦点与 Popover trigger");
    assert.equal(pcResult.popoverOpen, true, "点击编辑框胶囊应弹出预览 Popover");
    assert.equal(pcResult.popoverHeaderDisplay, "flex", "Popover 头部 .quote-preview-header 必须命中样式表 flex 布局");
    assert.equal(pcResult.popoverToggledClosed, true, "再次点击同一胶囊必须能正常切换关闭预览 Popover");
    assert.equal(pcResult.popoverClosedOnCompact, true, "切入审批紧凑态时必须自动关闭预览 Popover 不悬空");
    assert.equal(pcResult.popoverClosedOutside, true, "点击外部区域必须关闭引用预览 Popover");
    assert.equal(pcResult.attachmentsIntact, true, "清空引用绝不能误删外部 .composer-attachments 附件");
    assert.equal(pcResult.quotesCleared, true, "点击清空引用后引用栏应清空并隐藏");
    assert.equal(pcResult.singleLineCount, 1, "已发送单条引用应渲染 1 行微引用条");
    assert.equal(pcResult.multiChipCount, 2, "已发送多条引用应渲染单行横排微胶囊");
    assert.equal(pcResult.hasAnyExpandControl, false, "已发送气泡严禁存在任何展开控件或 aria-expanded 展开交互");
    assert.equal(pcResult.locatedPulsed, true, "点击已发送气泡引用条应直接定位原消息并触发高亮脉冲");

    // 2) 手机窄屏全屏文件页（390×844 + 粗指针触屏模拟）：悬浮吸底条 z-index > 300、留页第 2 次划词不互挡、计数递增
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true
    });
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    const mobileResult = await cdp.eval(`(async () => {
      const screen = document.getElementById("mobile-file-screen");
      screen.hidden = false;
      const line1 = screen.querySelector('[data-line="41"] .session-files-code-line').firstChild;
      const line2 = screen.querySelector('[data-line="42"] .session-files-code-line').firstChild;
      const range = document.createRange();
      range.setStart(line1, 0);
      range.setEnd(line1, line1.textContent.length);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise(r => setTimeout(r, 320));

      const mobileBar = document.querySelector(".quote-mobile-bar");
      const barStyle = mobileBar ? getComputedStyle(mobileBar) : null;
      const barVisible = Boolean(mobileBar && !mobileBar.hidden);
      const barPosition = barStyle?.position || "";
      const barZIndex = Number(barStyle?.zIndex || 0);

      mobileBar?.querySelector(".quote-mobile-bar-btn")?.click();
      await new Promise(r => setTimeout(r, 60));

      const screenStillOpen = !screen.hidden;
      const dock = document.querySelector(".quote-mobile-dock");
      const dockVisible = Boolean(dock && !dock.hidden);
      const dockText = dock?.querySelector(".quote-mobile-dock-count")?.textContent || "";
      const dockZIndex = dock ? Number(getComputedStyle(dock).zIndex || 0) : 0;

      // 回归 R1-13：手机全屏第 2 次划词时 dock 必须主动让位隐藏避免遮挡 mobileBar，点击后计数更新为 2 处
      const range2 = document.createRange();
      range2.setStart(line2, 0);
      range2.setEnd(line2, line2.textContent.length);
      sel.removeAllRanges();
      sel.addRange(range2);
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise(r => setTimeout(r, 320));
      const dockHiddenDuringSecondSelect = Boolean(dock?.hidden);
      const barVisibleOnSecondSelect = Boolean(mobileBar && !mobileBar.hidden);
      mobileBar?.querySelector(".quote-mobile-bar-btn")?.click();
      await new Promise(r => setTimeout(r, 60));
      const dockTextAfterSecond = dock?.querySelector(".quote-mobile-dock-count")?.textContent || "";

      // C-04 / B-03 回归：留页收集后再次划词并按返回键/Esc 取消选区，mobileBar 关闭且留页收集条 dock 必须恢复可见
      const coordinatorMod = await import("/core/overlay-coordinator.js");
      const range3 = document.createRange();
      range3.setStart(line1, 0);
      range3.setEnd(line1, line1.textContent.length);
      sel.removeAllRanges();
      sel.addRange(range3);
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise(r => setTimeout(r, 320));
      let backPrevented = false;
      coordinatorMod.handleOverlayEscape({ preventDefault() { backPrevented = true; }, stopPropagation() {} }, { kinds: ["quote-toolbar"] });
      const dockRestoredAfterEsc = Boolean(backPrevented && mobileBar?.hidden && dock && !dock.hidden && (dock.querySelector(".quote-mobile-dock-count")?.textContent || "").includes("已引用 2 处"));

      return {
        barVisible, barPosition, barZIndex, screenStillOpen, dockVisible, dockText, dockZIndex,
        dockHiddenDuringSecondSelect, barVisibleOnSecondSelect, dockTextAfterSecond, dockRestoredAfterEsc
      };
    })()`);

    assert.equal(mobileResult.barVisible, true, "手机全屏文件页划词后应展示悬浮吸底引用条");
    assert.equal(mobileResult.barPosition, "fixed", "手机吸底条必须 position: fixed 脱离文档流不顶飞选区");
    assert.ok(mobileResult.barZIndex > 300, `手机吸底条 z-index 必须 > 300，实际为 ${mobileResult.barZIndex}`);
    assert.equal(mobileResult.screenStillOpen, true, "手机全屏文件页点击引用后必须留在当前页方便连续收集");
    assert.equal(mobileResult.dockVisible, true, "留页收集后应展示计数与一键返回会话条");
    assert.match(mobileResult.dockText, /已引用 1 处/);
    assert.ok(mobileResult.dockZIndex > 300, `留页收集条 z-index 必须 > 300，实际为 ${mobileResult.dockZIndex}`);
    assert.equal(mobileResult.dockHiddenDuringSecondSelect, true, "第 2 次划词时计数条必须自动退让隐藏防止遮挡确认按钮");
    assert.equal(mobileResult.barVisibleOnSecondSelect, true, "第 2 次划词时悬浮引用条必须正常弹出");
    assert.match(mobileResult.dockTextAfterSecond, /已引用 2 处/);
    assert.equal(mobileResult.dockRestoredAfterEsc, true, "留页收集后再次划词按返回键/Esc 取消时必须恢复留页收集条而不销毁计数");

    assert.deepEqual(cdp.exceptions, [], `真实浏览器执行期间不应出现未捕获 JS 异常: ${cdp.exceptions.join("; ")}`);
  } finally {
    await cdp.close();
    try { chrome.kill(); } catch {}
    server.close();
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("已发送消息气泡内引用胶囊与编辑区视觉/结构一致且最大宽度为 240px", async () => {
  const css = await readFile(path.join(repoRoot, "assets/harness/style.css"), "utf8");
  const renderSrc = await readFile(path.join(repoRoot, "assets/harness/features/quotes/render.js"), "utf8");
  assert.match(css, /\.message-quotes-bar\.is-single\{max-width:min\(100%,240px\)\}/);
  assert.match(css, /\.message-quote-line,\.message-quote-chip\{[^}]*max-width:min\(100%,240px\)[^}]*min-height:28px;padding:4px 8px;border:1px solid var\(--line\);border-radius:8px;background:color-mix\(in srgb,var\(--text\) 4%,var\(--composer-bg\)\)/);
  assert.match(css, /\.message-quote-icon\{width:14px;height:14px;flex:0 0 14px;color:var\(--muted\)\}/);
  assert.match(css, /\.message-quote-line\[data-kind="workspaceFile"\] \.message-quote-icon/);
  assert.match(css, /\.message-quote-line \.message-quote-label:not\(:last-child\),\s*\.message-quote-chip \.message-quote-label:not\(:last-child\)\{flex:0 0 auto;max-width:110px\}/);
  assert.doesNotMatch(css, /@media\(pointer:coarse\),\(max-width:760px\)\{[\s\S]*?\.message-quotes-bar\{max-width:100%\}/);
  assert.match(renderSrc, /const hasPath = Boolean\(quote\.path\);\s*const preview = hasPath \? "" : quotePreviewText\(quote\);/);
});
