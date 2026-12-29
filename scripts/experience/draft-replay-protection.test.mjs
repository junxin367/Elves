// 阶段 2（A2-5）长期回归测试：在真实构建工作区回放页面上覆盖 no-loss.mjs 未涵盖的三类草稿保护路径：
// 1. 未发送保护弹窗（侧边会话「覆盖当前草稿」二次确认与取消/确认语义 + 主会话非空草稿防覆盖拦截）；
// 2. 带附件的草稿（切会话不丢不串、刷新保留、发送失败保留）；
// 3. 新建会话页草稿（$new 切已有会话不串、切回与刷新保留、创建失败保留）。

import "../harness-test-safety.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { waitForPageCondition } from "../harness-browser-cdp.mjs";
import { flushPendingBrowserUserDataDirs } from "../harness-browser-launcher.mjs";
import { sleep } from "./probe.mjs";
import { REPO_ROOT, buildHistory, clickElement, openWorkspaceApp } from "./replay.mjs";

const ASSET_ROOT = path.resolve(process.env.ELVES_EXPERIENCE_ASSETS || path.join(REPO_ROOT, "assets", "harness"));
const MAIN_TID = "th-conv-rich";
const OTHER_TID = "th-tools";
const SIDE_TID = "antigravity-side-a25";

// 合法 1×1 透明 PNG 二进制，用于真实 <input type="file"> 附件添加
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const MAIN_FORM_EXPR = `[...document.querySelectorAll('.conversation-pane[data-pane-kind="main"] form.composer')].find(x => window.__ux.visible(x))`;
const SIDE_FORM_EXPR = `[...document.querySelectorAll('.conversation-pane[data-pane-kind="side"] form.composer')].find(x => window.__ux.visible(x))`;

async function readComposerState(cdp, formExpr = MAIN_FORM_EXPR) {
  return cdp.eval(`(() => {
    const form = ${formExpr};
    if (!form) return { found: false, text: "", attachments: 0 };
    const ed = form.querySelector(".ProseMirror, .prompt-editor");
    const text = ed ? (ed.innerText || "").replace(/\\u200b|\\ufeff/g, "").trim() : "";
    const attachments = form.querySelectorAll(".composer-attachment").length;
    return { found: true, text, attachments };
  })()`);
}

async function focusAndInsertText(cdp, selectorList, text) {
  await clickElement(cdp, selectorList);
  await sleep(120);
  await cdp.send("Input.insertText", { text });
  await sleep(150);
}

async function failSendEndpoint(cdp, urlPattern = "/api/action/(send|create)\\b") {
  await cdp.eval(`(() => {
    if (window.__a25OrigFetch) {
      window.__a25SendCalls = 0;
      window.__a25SendSettled = 0;
      window.__a25SendInFlight = 0;
      return 1;
    }
    const real = window.fetch.bind(window);
    window.__a25OrigFetch = real;
    window.__a25SendCalls = 0;
    window.__a25SendSettled = 0;
    window.__a25SendInFlight = 0;
    const re = new RegExp(${JSON.stringify(urlPattern)});
    window.fetch = async (...args) => {
      const url = String(args[0]?.url ?? args[0] ?? "");
      if (re.test(url)) {
        window.__a25SendCalls += 1;
        window.__a25SendInFlight += 1;
        try {
          return new Response(JSON.stringify({ error: "模拟发送失败" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        } finally {
          queueMicrotask(() => {
            window.__a25SendInFlight = Math.max(0, window.__a25SendInFlight - 1);
            window.__a25SendSettled += 1;
          });
        }
      }
      return real(...args);
    };
    return 1;
  })()`);
}

async function waitTwoFrames(cdp) {
  await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
}

async function waitForPersistedDraft(cdp, threadKey, { text = "", attachments = 0 } = {}) {
  await waitForPageCondition(
    cdp,
    `(() => {
      const suffix = ${JSON.stringify(`:${threadKey}`)};
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith("elves:drafts:v2:draft:") || !k.endsWith(suffix)) continue;
        try {
          const parsed = JSON.parse(localStorage.getItem(k) || "null");
          if (!parsed || typeof parsed !== "object") continue;
          const savedText = typeof parsed.text === "string" ? parsed.text.trim() : "";
          const savedAtts = Array.isArray(parsed.attachments) ? parsed.attachments.length : 0;
          if (savedText === ${JSON.stringify(text)} && savedAtts === ${attachments}) return true;
        } catch {}
      }
      return false;
    })()`,
    { timeoutMs: 8000 },
  );
}

async function waitForVisibleMainPane(cdp, expectedThreadId) {
  await waitForPageCondition(
    cdp,
    `(() => {
      const pane = [...document.querySelectorAll('.conversation-pane[data-pane-kind="main"]')].find(el => window.__ux.visible(el));
      if (!pane) return false;
      if ((pane.getAttribute("data-thread-id") || "") !== ${JSON.stringify(expectedThreadId)}) return false;
      const form = pane.querySelector("form.composer");
      const ed = form?.querySelector(".ProseMirror, .prompt-editor");
      return Boolean(form && ed && window.__ux.visible(form));
    })()`,
    { timeoutMs: 8000 },
  );
  await waitTwoFrames(cdp);
}

async function waitForMainComposerHydrated(cdp, { text, attachments = 0 }) {
  await waitForPageCondition(
    cdp,
    `(() => {
      const form = ${MAIN_FORM_EXPR};
      if (!form) return false;
      const ed = form.querySelector(".ProseMirror, .prompt-editor");
      const curText = ed ? (ed.innerText || "").replace(/\\u200b|\\ufeff/g, "").trim() : "";
      const curAtts = form.querySelectorAll(".composer-attachment").length;
      return curText === ${JSON.stringify(text)} && curAtts === ${attachments};
    })()`,
    { timeoutMs: 8000 },
  );
  await waitTwoFrames(cdp);
}

async function waitForFailedSendSettled(cdp, { threadKey = "", text = "", attachments = 0 } = {}) {
  await waitForPageCondition(
    cdp,
    `(() => {
      if ((window.__a25SendCalls || 0) < 1 || (window.__a25SendSettled || 0) < 1 || (window.__a25SendInFlight || 0) > 0) return false;
      const form = ${MAIN_FORM_EXPR};
      if (!form) return false;
      const sendBtn = form.querySelector('[data-role="composer-send-button"]');
      if (!sendBtn || sendBtn.disabled || sendBtn.classList.contains("cursor-wait")) return false;
      const pane = form.closest('.conversation-pane[data-pane-kind="main"]');
      const hasRecoveryBanner = Boolean(pane && [...pane.querySelectorAll('[data-role="failed-recovery-row"]')].some(el => window.__ux.visible(el)));
      const hasErrorToast = [...document.querySelectorAll('.elves-toast-item, [data-toast-id], [role="alert"]')].some(
        el => window.__ux.visible(el) && /模拟发送失败|失败/.test(el.textContent || ""),
      );
      return hasRecoveryBanner || hasErrorToast;
    })()`,
    { timeoutMs: 8000 },
  );
  if (threadKey) {
    await waitForPersistedDraft(cdp, threadKey, { text, attachments });
  }
  await sleep(350);
  await waitTwoFrames(cdp);
}

async function waitForRestoreButton(cdp, paneKind) {
  await waitForPageCondition(
    cdp,
    `(() => {
      const pane = document.querySelector('.conversation-pane[data-pane-kind=${JSON.stringify(paneKind)}]');
      return Boolean(pane && [...pane.querySelectorAll("button")].find(b => /恢复输入/.test(b.textContent || "") && window.__ux.visible(b)));
    })()`,
    { timeoutMs: 8000 },
  );
}

async function waitForOverwriteDialog(cdp) {
  await waitForPageCondition(
    cdp,
    `(() => {
      const dlg = [...document.querySelectorAll('[role="alertdialog"], [role="dialog"]')].find(d => window.__ux.visible(d));
      return Boolean(dlg && /覆盖当前草稿/.test(dlg.innerText || ""));
    })()`,
    { timeoutMs: 6000 },
  );
}

async function openDraftReplayApp(extraPatch = null) {
  const mainHistory = buildHistory(6);
  const otherHistory = buildHistory(6, { prefix: "o" });
  const sideHistory = buildHistory(4, { prefix: "sd" });
  return openWorkspaceApp({
    assetRoot: ASSET_ROOT,
    width: 1440,
    height: 1000,
    cpu: 1,
    desktop: true,
    mobile: false,
    startThread: MAIN_TID,
    history: {
      [MAIN_TID]: mainHistory,
      [OTHER_TID]: otherHistory,
      [SIDE_TID]: sideHistory,
    },
    patchState: base => {
      const patched = {
        ...base,
        approvalMode: "none",
        threads: {
          ...base.threads,
          [MAIN_TID]: {
            ...base.threads[MAIN_TID],
            backend: "antigravity",
            instanceId: "antigravity:local",
            capabilities: { subagents: true, sideThreads: true },
          },
          [SIDE_TID]: {
            id: SIDE_TID,
            title: "草稿保护侧边会话",
            cwd: "E:\\code\\elves-alpha",
            backend: "antigravity",
            instanceId: "antigravity:local",
            instanceName: "Antigravity",
            model: "Gemini Carbon",
            reasoningEffort: "medium",
            status: { type: "idle" },
            updatedAt: Math.floor(Date.now() / 1000),
            parentThreadId: MAIN_TID,
            isSideThread: true,
            ephemeral: false,
            capabilities: { subagents: true, sideThreads: true },
          },
        },
        relatedThreadsByThread: {
          ...base.relatedThreadsByThread,
          [MAIN_TID]: {
            sideThreads: [
              {
                threadId: SIDE_TID,
                id: SIDE_TID,
                parentThreadId: MAIN_TID,
                title: "草稿保护侧边会话",
                backend: "antigravity",
                instanceId: "antigravity:local",
                status: { type: "idle" },
                ephemeral: false,
                updatedAt: Math.floor(Date.now() / 1000),
              },
            ],
          },
        },
      };
      return extraPatch ? extraPatch(patched) : patched;
    },
  });
}

test("A2-5：未发送保护弹窗（侧边覆盖当前草稿确认 + 主会话非空防覆盖拦截）", async () => {
  const app = await openDraftReplayApp();
  try {
    const { cdp } = app;
    await failSendEndpoint(cdp);

    // 1) 主会话发送失败生成恢复横幅：输入框非空时禁用「恢复输入」防止误覆盖未发送草稿，清空后可恢复
    await focusAndInsertText(cdp, ['.conversation-pane[data-pane-kind="main"] form.composer .ProseMirror'], "主会话失败原草稿");
    await sleep(300);
    await clickElement(cdp, ['.conversation-pane[data-pane-kind="main"] [data-role="composer-send-button"]']);
    await waitForRestoreButton(cdp, "main");
    await focusAndInsertText(cdp, ['.conversation-pane[data-pane-kind="main"] form.composer .ProseMirror'], "追加未发送");
    const mainProtected = await cdp.eval(`(() => {
      const pane = document.querySelector('.conversation-pane[data-pane-kind="main"]');
      const btn = [...pane.querySelectorAll("button")].find(b => /恢复输入/.test(b.textContent || "") && window.__ux.visible(b));
      return { disabled: Boolean(btn?.disabled), text: pane.innerText || "" };
    })()`);
    assert.equal(mainProtected.disabled, true, "主会话存在未发送草稿时，失败恢复「恢复输入」按钮必须保持禁用防覆盖");
    assert.match(mainProtected.text, /清空当前输入后可恢复/, "主会话失败恢复横幅须提示当前草稿受保护");

    // 清空主会话输入框后，「恢复输入」解除禁用并能还原失败原草稿
    await clickElement(cdp, ['.conversation-pane[data-pane-kind="main"] form.composer .ProseMirror']);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    await sleep(250);
    await clickElement(cdp, ['.conversation-pane[data-pane-kind="main"] button'], "恢复输入");
    await sleep(300);
    assert.equal((await readComposerState(cdp, MAIN_FORM_EXPR)).text, "主会话失败原草稿", "清空当前输入后点击恢复输入应还原原失败草稿");

    // 2) 侧边会话发送失败后修改草稿，点击「恢复输入」必须弹出「覆盖当前草稿」确认弹窗
    await clickElement(cdp, ["#open-session-tools", "[data-action='open-session-tools']", "button[aria-label='会话菜单']"]);
    await sleep(300);
    await clickElement(cdp, [`[data-menu-key="side:${SIDE_TID}"]`]);
    await waitForPageCondition(cdp, `Boolean(document.querySelector('.conversation-pane[data-pane-kind="side"] form.composer .ProseMirror'))`, {
      timeoutMs: 12000,
    });
    await sleep(400);
    await focusAndInsertText(cdp, ['.conversation-pane[data-pane-kind="side"] form.composer .ProseMirror'], "侧边失败原草稿");
    await sleep(300);
    await clickElement(cdp, ['.conversation-pane[data-pane-kind="side"] [data-role="composer-send-button"]']);
    await waitForRestoreButton(cdp, "side");
    await focusAndInsertText(cdp, ['.conversation-pane[data-pane-kind="side"] form.composer .ProseMirror'], "新改未发");
    await sleep(200);
    await clickElement(cdp, ['.conversation-pane[data-pane-kind="side"] button'], "恢复输入");
    await waitForOverwriteDialog(cdp);
    // 点取消：保留未发送新改草稿
    await clickElement(cdp, ['[role="alertdialog"] button', '[role="dialog"] button'], "取消");
    await sleep(300);
    assert.equal((await readComposerState(cdp, SIDE_FORM_EXPR)).text, "侧边失败原草稿新改未发", "取消「覆盖当前草稿」保护弹窗后，必须保留未发送新草稿");
    // 再次点击恢复并确认覆盖：还原为失败原草稿
    await clickElement(cdp, ['.conversation-pane[data-pane-kind="side"] button'], "恢复输入");
    await waitForOverwriteDialog(cdp);
    await clickElement(cdp, ['[role="alertdialog"] button', '[role="dialog"] button'], "恢复输入");
    await sleep(300);
    assert.equal((await readComposerState(cdp, SIDE_FORM_EXPR)).text, "侧边失败原草稿", "确认「覆盖当前草稿」后应还原失败原草稿");
  } finally {
    await app.close();
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
  }
});

test("A2-5：带附件的草稿在切会话、刷新与发送失败后均保留且不串会话", async () => {
  const pngBytes = Buffer.from(TINY_PNG_BASE64, "base64");
  const tmpPng = path.join(os.tmpdir(), `elves-a25-${process.pid}-${Date.now()}.png`);
  let app = null;
  try {
    fs.writeFileSync(tmpPng, pngBytes);
    app = await openDraftReplayApp();
    const stagedId = "11111111-2222-4333-8444-555555555555";
    const [origHandler] = app.mock.server.listeners("request");
    app.mock.server.removeAllListeners("request");
    app.mock.server.on("request", async (req, res) => {
      const pathname = new URL(req.url, "http://127.0.0.1").pathname;
      if (pathname === "/api/input-files" && req.method === "POST") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const raw = Buffer.concat(chunks).toString("latin1");
        const m = raw.match(/name="manifest"\r\n\r\n(\[[\s\S]*?\])\r\n--/);
        const manifest = m ? JSON.parse(m[1]) : [{ kind: "file", name: path.basename(tmpPng), size: pngBytes.length }];
        const inputs = manifest.map((entry, index) => ({
          kind: entry.kind || "file",
          name: entry.name || path.basename(tmpPng),
          size: entry.size ?? pngBytes.length,
          staged: { id: stagedId, index, entries: 1 },
        }));
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, inputs }));
        return;
      }
      if (pathname.startsWith(`/api/input-files/${stagedId}/`) && (req.method === "HEAD" || req.method === "GET")) {
        res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(pngBytes.length) });
        res.end(req.method === "HEAD" ? undefined : pngBytes);
        return;
      }
      origHandler(req, res);
    });
    const { cdp } = app;
    await cdp.send("DOM.enable");
    await focusAndInsertText(cdp, ['.conversation-pane[data-pane-kind="main"] form.composer .ProseMirror'], "带附件草稿正文");

    // 通过真实隐藏 <input type="file"> 挂入 PNG 图片附件
    const doc = await cdp.send("DOM.getDocument", { depth: -1 });
    const queried = await cdp.send("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector: '.conversation-pane[data-pane-kind="main"] form.composer input[type="file"][accept*="image"]',
    });
    assert.ok(queried.nodeId > 0, "主会话编辑区必须存在图片 file input");
    await cdp.send("DOM.setFileInputFiles", { nodeId: queried.nodeId, files: [tmpPng] });
    await waitForPageCondition(cdp, `document.querySelectorAll('.conversation-pane[data-pane-kind="main"] .composer-attachment').length === 1`, {
      timeoutMs: 6000,
    });
    await waitForPersistedDraft(cdp, MAIN_TID, { text: "带附件草稿正文", attachments: 1 });

    // 切到另一会话 B：不能串出附件或正文（保留 700ms 覆盖异步 IndexedDB composer.loadDraft 完成周期，防止异步串稿尚未返回即抢跑）
    await clickElement(cdp, [`#sidebar-content [data-thread-id="${OTHER_TID}"]`, `[data-thread-id="${OTHER_TID}"]`]);
    await waitForVisibleMainPane(cdp, OTHER_TID);
    await sleep(700);
    const otherState = await readComposerState(cdp);
    assert.equal(otherState.found, true, "切到其他会话后输入区必须已挂载");
    assert.equal(otherState.text, "", "切到其他会话后正文草稿必须为空");
    assert.equal(otherState.attachments, 0, "切到其他会话后附件不能串过去");

    // 切回原会话 A：正文和附件都在
    await clickElement(cdp, [`#sidebar-content [data-thread-id="${MAIN_TID}"]`, `[data-thread-id="${MAIN_TID}"]`]);
    await waitForVisibleMainPane(cdp, MAIN_TID);
    await waitForMainComposerHydrated(cdp, { text: "带附件草稿正文", attachments: 1 });
    const backState = await readComposerState(cdp);
    assert.equal(backState.text, "带附件草稿正文", "切回会话后正文草稿须保留");
    assert.equal(backState.attachments, 1, "切回会话后图片附件须保留");

    // 刷新页面：正文和附件仍在（先标记旧文档，避免 Page.reload 尚未切文档时误命中旧 DOM）
    await cdp.eval("window.__a25ReloadMark = 1; 1");
    await cdp.send("Page.reload");
    await waitForPageCondition(
      cdp,
      `!window.__a25ReloadMark && Boolean(document.querySelector('.conversation-pane[data-pane-kind="main"][data-thread-id="${MAIN_TID}"] form.composer .ProseMirror')) && document.querySelectorAll('.conversation-pane[data-pane-kind="main"] .composer-attachment').length === 1`,
      { timeoutMs: 12000 },
    );
    await waitForMainComposerHydrated(cdp, { text: "带附件草稿正文", attachments: 1 });
    const reloadState = await readComposerState(cdp);
    assert.equal(reloadState.text, "带附件草稿正文", "刷新页面后正文草稿须保留");
    assert.equal(reloadState.attachments, 1, "刷新页面后图片附件须保留");

    // 发送失败：正文和附件仍留在输入框
    await failSendEndpoint(cdp);
    await clickElement(cdp, ['.conversation-pane[data-pane-kind="main"] [data-role="composer-send-button"]']);
    await waitForFailedSendSettled(cdp, { threadKey: MAIN_TID, text: "带附件草稿正文", attachments: 1 });
    assert.ok((await cdp.eval("window.__a25SendCalls")) >= 1, "应真实发出发送请求");
    const failedState = await readComposerState(cdp);
    assert.equal(failedState.text, "带附件草稿正文", "发送失败后正文草稿须留在输入框");
    assert.equal(failedState.attachments, 1, "发送失败后图片附件须留在输入框");
  } finally {
    try {
      await app?.close();
    } finally {
      fs.rmSync(tmpPng, { force: true });
      await flushPendingBrowserUserDataDirs({ waitRetry: true });
    }
  }
});

test("A2-5：新建会话页草稿（$new）在切已有会话、切回、刷新与创建失败后均保留且不串", async () => {
  const app = await openDraftReplayApp();
  try {
    const { cdp } = app;
    await clickElement(cdp, ['[data-sidebar-new-session="true"]']);
    await waitForPageCondition(
      cdp,
      `Boolean(document.querySelector('[data-role="new-chat-creation-bar"]') && document.querySelector('.conversation-pane[data-pane-kind="main"] form.composer .ProseMirror'))`,
      { timeoutMs: 8000 },
    );
    await waitForVisibleMainPane(cdp, "");

    await focusAndInsertText(cdp, ['.conversation-pane[data-pane-kind="main"] form.composer .ProseMirror'], "新建会话页草稿内容");
    await waitForPersistedDraft(cdp, "$new", { text: "新建会话页草稿内容", attachments: 0 });

    // 切到已有会话：不串稿（保留 700ms 覆盖异步 IndexedDB composer.loadDraft 完成周期，防止异步串稿尚未返回即抢跑）
    await clickElement(cdp, [`#sidebar-content [data-thread-id="${MAIN_TID}"]`, `[data-thread-id="${MAIN_TID}"]`]);
    await waitForVisibleMainPane(cdp, MAIN_TID);
    await sleep(700);
    const existingState = await readComposerState(cdp);
    assert.equal(existingState.found, true, "切到已有会话后输入区必须已挂载");
    assert.equal(existingState.text, "", "切到已有会话时新建会话页草稿不能串入");

    // 切回新建会话页：草稿仍在
    await clickElement(cdp, ['[data-sidebar-new-session="true"]']);
    await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-role="new-chat-creation-bar"]'))`, { timeoutMs: 8000 });
    await waitForVisibleMainPane(cdp, "");
    await waitForMainComposerHydrated(cdp, { text: "新建会话页草稿内容", attachments: 0 });
    assert.equal((await readComposerState(cdp)).text, "新建会话页草稿内容", "切回新建会话页后草稿必须保留");

    // 刷新页面：仍在新建页且草稿保留（先标记旧文档，确保在刷新后的新文档上采样）
    await cdp.eval("window.__a25ReloadMark = 1; 1");
    await cdp.send("Page.reload");
    await waitForPageCondition(
      cdp,
      `!window.__a25ReloadMark && Boolean(document.querySelector('[data-role="new-chat-creation-bar"]') && document.querySelector('.conversation-pane[data-pane-kind="main"] form.composer .ProseMirror'))`,
      { timeoutMs: 12000 },
    );
    await waitForVisibleMainPane(cdp, "");
    await waitForMainComposerHydrated(cdp, { text: "新建会话页草稿内容", attachments: 0 });
    assert.equal((await readComposerState(cdp)).text, "新建会话页草稿内容", "刷新页面后新建会话页草稿必须保留");

    // 创建发送失败：草稿仍在输入框
    await failSendEndpoint(cdp);
    await clickElement(cdp, ['.conversation-pane[data-pane-kind="main"] [data-role="composer-send-button"]']);
    await waitForFailedSendSettled(cdp, { threadKey: "$new", text: "新建会话页草稿内容", attachments: 0 });
    assert.ok((await cdp.eval("window.__a25SendCalls")) >= 1, "应真实发出新建发送请求");
    assert.equal((await readComposerState(cdp)).text, "新建会话页草稿内容", "新建发送失败后草稿必须留在输入框");
  } finally {
    await app.close();
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
  }
});
