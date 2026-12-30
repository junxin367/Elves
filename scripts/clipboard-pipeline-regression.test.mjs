import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { launchHeadlessBrowser, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable } from "./harness-browser-launcher.mjs";
import { serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";
import { spawnHiddenSync } from "./hidden-process.mjs";
import { REPO_ROOT, ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const HARNESS_ASSET_ROOT = path.join(REPO_ROOT, "assets/harness");

/**
 * 在 Node 环境中临时伪造安全上下文下的 navigator.clipboard + ClipboardItem，
 * 完整捕获每次写入的 MIME 类型数组、text/plain 与 text/html 原文，并支持按需注入拒绝错误。
 */
async function withMockClipboardApi(optionsOrFn, maybeFn) {
  const options = typeof optionsOrFn === "function" ? {} : optionsOrFn || {};
  const fn = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevItemDesc = Object.getOwnPropertyDescriptor(globalThis, "ClipboardItem");
  const records = [];

  class FakeClipboardItem {
    constructor(items) {
      this._items = items;
      this.types = Object.keys(items);
    }
    async getType(type) {
      return this._items[type];
    }
  }

  const fakeClipboard = {
    async writeText(text) {
      if (options.rejectWriteText) {
        throw new Error("writeText denied");
      }
      records.push({
        via: "writeText",
        types: ["text/plain"],
        plain: String(text),
        html: null,
      });
    },
    async write(items) {
      if (options.rejectWrite) {
        throw new Error("write denied");
      }
      for (const item of items) {
        const types = [...item.types];
        const plainBlob = types.includes("text/plain") ? await item.getType("text/plain") : null;
        const htmlBlob = types.includes("text/html") ? await item.getType("text/html") : null;
        records.push({
          via: "write",
          types,
          plain: plainBlob ? await plainBlob.text() : null,
          html: htmlBlob ? await htmlBlob.text() : null,
        });
      }
    },
  };

  Object.defineProperty(globalThis, "ClipboardItem", {
    value: FakeClipboardItem,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: { clipboard: fakeClipboard },
    configurable: true,
    writable: true,
  });

  try {
    return await fn(records);
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
    else delete globalThis.navigator;
    if (prevItemDesc) Object.defineProperty(globalThis, "ClipboardItem", prevItemDesc);
    else delete globalThis.ClipboardItem;
  }
}

function detachFakeDomNode(node) {
  if (node.parentElement) {
    const idx = node.parentElement.children.indexOf(node);
    if (idx >= 0) node.parentElement.children.splice(idx, 1);
    node.parentElement = null;
  }
  node.isConnected = false;
}

function withTempTscWorkdir(prefix, fn) {
  const tscEntry = path.join(REPO_ROOT, "node_modules/typescript/bin/tsc");
  if (!existsSync(tscEntry)) {
    assert.fail(`UNMEASURED: 未找到 TypeScript 编译器入口：${tscEntry}`);
  }
  const tempParent = path.join(REPO_ROOT, "temp");
  mkdirSync(tempParent, { recursive: true });
  const tmpDir = mkdtempSync(path.join(tempParent, prefix));
  try {
    return fn({ tscEntry, tmpDir });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * 构造无 navigator.clipboard（或保留外部注入 navigator）的 HTTP 非安全上下文假 DOM，
 * 支持校验 textarea 样式、copy 事件双格式 clipboardData、焦点恢复（含 isConnected 检查）、节点清理、异常处理与 elves-copy 事件。
 */
async function withMockHttpExecCommandEnv(
  {
    execResult = true,
    execThrows = null,
    fireCopyEvent = true,
    setDataThrows = false,
    minimalTextarea = false,
    omitRemove = false,
    previousDisconnected = false,
    keepNavigator = false,
  } = {},
  fn,
) {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevHtmlElDesc = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");

  class FakeElement {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this.style = {};
      this.attrs = new Map();
      this.listeners = new Map();
      this.parentElement = null;
      this.isConnected = true;
      this.value = "";
      this.readOnly = false;
      this.selected = false;
      this.selectionRange = null;
      this.focusCalls = [];
    }
    setAttribute(name, value) {
      this.attrs.set(String(name), String(value));
    }
    addEventListener(type, listener) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(listener);
    }
    removeEventListener(type, listener) {
      this.listeners.get(type)?.delete(listener);
    }
    focus(opts) {
      this.focusCalls.push(opts);
    }
    select() {
      this.selected = true;
    }
    setSelectionRange(start, end) {
      this.selectionRange = [start, end];
    }
    remove() {
      detachFakeDomNode(this);
    }
  }

  const body = {
    children: [],
    append(...nodes) {
      for (const node of nodes) {
        node.parentElement = body;
        node.isConnected = true;
        this.children.push(node);
      }
    },
  };

  const state = {
    execResult,
    execThrows,
    fireCopyEvent,
    setDataThrows,
    execCalls: [],
    copyEvents: [],
    clipboardDataRecords: [],
    createdTextareas: [],
    previousActive: new FakeElement("button"),
  };
  body.append(state.previousActive);
  if (previousDisconnected) {
    state.previousActive.isConnected = false;
  }

  const fakeDoc = {
    body,
    activeElement: state.previousActive,
    createElement(tag) {
      if (tag === "textarea" && minimalTextarea) {
        const tiny = {
          tagName: "TEXTAREA",
          style: {},
          value: "",
          readOnly: false,
          selected: false,
          parentElement: null,
          select() {
            this.selected = true;
          },
          ...(omitRemove
            ? {}
            : {
                remove() {
                  detachFakeDomNode(this);
                },
              }),
        };
        state.createdTextareas.push(tiny);
        return tiny;
      }
      const el = new FakeElement(tag);
      if (omitRemove) delete el.remove;
      if (tag === "textarea") state.createdTextareas.push(el);
      return el;
    },
    execCommand(cmd) {
      state.execCalls.push(cmd);
      if (state.execThrows) {
        throw state.execThrows;
      }
      const current = state.createdTextareas.at(-1);
      if (cmd === "copy" && state.fireCopyEvent && current && current.listeners instanceof Map) {
        const data = {};
        let defaultPrevented = false;
        const copyEvent = {
          type: "copy",
          clipboardData: {
            setData(type, val) {
              if (state.setDataThrows) throw new Error("setData blocked");
              data[type] = String(val);
            },
          },
          preventDefault() {
            defaultPrevented = true;
          },
        };
        for (const handler of [...(current.listeners.get("copy") ?? [])]) {
          handler(copyEvent);
        }
        state.clipboardDataRecords.push({ data, defaultPrevented });
      }
      return Boolean(state.execResult);
    },
    dispatchEvent(ev) {
      state.copyEvents.push(ev?.type || "");
      return true;
    },
  };

  Object.defineProperty(globalThis, "HTMLElement", { value: FakeElement, configurable: true, writable: true });
  if (!keepNavigator) {
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, "document", { value: fakeDoc, configurable: true, writable: true });
  Object.defineProperty(globalThis, "window", { value: { document: fakeDoc }, configurable: true, writable: true });

  try {
    return await fn(state);
  } finally {
    if (!keepNavigator) {
      if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
      else delete globalThis.navigator;
    }
    if (prevDocDesc) Object.defineProperty(globalThis, "document", prevDocDesc);
    else delete globalThis.document;
    if (prevWindowDesc) Object.defineProperty(globalThis, "window", prevWindowDesc);
    else delete globalThis.window;
    if (prevHtmlElDesc) Object.defineProperty(globalThis, "HTMLElement", prevHtmlElDesc);
    else delete globalThis.HTMLElement;
  }
}

/**
 * 懒启动共享无头 Chromium + Vite/静态资源混合测试宿（M3 加固）：
 * - 缓存建在工作树 temp/ 下并配置 optimizeDeps.entries + holdUntilCrawlEnd: true 杜绝冷缓存 504；
 * - 提供虚拟测试桥 /__clipboard_test_bridge.ts 让浏览器一次性加载真实 React 组件与剪贴板/编辑框模块；
 * - 启动中途异常与 close() 均逐段 try/finally 清理浏览器、HTTP 服务、Vite 实例与临时缓存目录；
 * - openFreshHost 超时统一抛 UNMEASURED: 前缀。
 */
let sharedViteBrowser = null;

async function ensureSharedViteBrowser() {
  if (sharedViteBrowser) return sharedViteBrowser;
  const exe = await findHeadlessBrowserExecutable();
  if (!exe) {
    assert.fail("UNMEASURED: 未检测到可用的无头浏览器（chrome-headless-shell / Chromium / Chrome / Edge）");
  }
  const { createServer } = await import("vite");
  const uiSrc = path.join(REPO_ROOT, "packages/elves-ui/src");
  const wsSrc = path.join(REPO_ROOT, "apps/elves-workspace/src");
  const tempParent = path.join(REPO_ROOT, "temp");
  mkdirSync(tempParent, { recursive: true });
  const cacheDir = mkdtempSync(path.join(tempParent, "ui038-vite-cache-"));

  const VIRTUAL_BRIDGE_URL = "/__clipboard_test_bridge.ts";
  const VIRTUAL_BRIDGE_ID = "\0ui038-clipboard-test-bridge.ts";
  const bridgePlugin = {
    name: "ui038-clipboard-test-bridge",
    resolveId(id) {
      if (id === VIRTUAL_BRIDGE_URL) return VIRTUAL_BRIDGE_ID;
      return null;
    },
    load(id) {
      if (id !== VIRTUAL_BRIDGE_ID) return null;
      return [
        'import React, { useRef, useState } from "react";',
        'import { createRoot } from "react-dom/client";',
        'import { isElvesClipboardHtml, mintClipboardHtml, setClipboardNotifier } from "@elves/ui/lib/clipboard";',
        'import { MarkdownView } from "/src/engines/markdown/MarkdownView.tsx";',
        'import { CommandShellBlock } from "/src/workspace/conversation/ToolOutputViews.tsx";',
        'import { createProseMirrorPromptBridge, getMountedProseMirrorRuntime } from "/src/workspace/conversation/prosemirrorPromptBridge.ts";',
        'import { handlePastedTextAndMentions } from "/src/workspace/conversation/usePromptComposerInputHelpers.ts";',
        'import { useMessageEditRichEditor } from "/src/workspace/conversation/useMessageEditRichEditor.ts";',
        'import { MobileReaderOverlay } from "/src/workspace/reader/MobileReaderOverlay.tsx";',
        'import { SubagentSessionView } from "/src/workspace/reader/SubagentSessionView.tsx";',
        'import { WorkspaceApp } from "/src/workspace/WorkspaceApp.tsx";',
        'import { executeQuoteToolbarCopy } from "/src/workspace/conversation/QuoteSelectionToolbarParts.tsx";',
        'import { workspaceStores } from "/src/stores/index.ts";',
        "function installMockBrowserClipboard() {",
        "  const records = [];",
        '  const origDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");',
        '  Object.defineProperty(Navigator.prototype, "clipboard", {',
        "    configurable: true,",
        "    value: {",
        "      async writeText(text) {",
        '        records.push({ types: ["text/plain"], plain: String(text), html: null });',
        "      },",
        "      async write(items) {",
        "        for (const item of items) {",
        "          const types = [...item.types];",
        '          const plain = types.includes("text/plain") ? await (await item.getType("text/plain")).text() : null;',
        '          const html = types.includes("text/html") ? await (await item.getType("text/html")).text() : null;',
        "          records.push({ types, plain, html });",
        "        }",
        "      },",
        "    },",
        "  });",
        "  return {",
        "    records,",
        "    restore() {",
        '      if (origDesc) Object.defineProperty(Navigator.prototype, "clipboard", origDesc);',
        "      else delete Navigator.prototype.clipboard;",
        "    },",
        "  };",
        "}",
        "export {",
        "  React,",
        "  useRef,",
        "  useState,",
        "  createRoot,",
        "  isElvesClipboardHtml,",
        "  mintClipboardHtml,",
        "  setClipboardNotifier,",
        "  MarkdownView,",
        "  CommandShellBlock,",
        "  createProseMirrorPromptBridge,",
        "  getMountedProseMirrorRuntime,",
        "  handlePastedTextAndMentions,",
        "  useMessageEditRichEditor,",
        "  MobileReaderOverlay,",
        "  SubagentSessionView,",
        "  WorkspaceApp,",
        "  executeQuoteToolbarCopy,",
        "  workspaceStores,",
        "  installMockBrowserClipboard,",
        "};",
      ].join("\n");
    },
  };

  let vite = null;
  let server = null;
  let browser = null;

  try {
    vite = await createServer({
      configFile: false,
      root: path.join(REPO_ROOT, "apps/elves-workspace"),
      base: "/",
      cacheDir,
      plugins: [bridgePlugin],
      resolve: {
        alias: [
          { find: "@", replacement: wsSrc },
          { find: /^@elves\/ui\/styles\/(.*)$/, replacement: `${path.join(uiSrc, "styles")}/$1` },
          { find: /^@elves\/ui\/lib\/(.*)$/, replacement: `${path.join(uiSrc, "lib")}/$1` },
          { find: "@elves/ui", replacement: path.join(uiSrc, "index.ts") },
        ],
      },
      optimizeDeps: {
        entries: [
          path.join(wsSrc, "workspace/conversation/usePromptComposerInputHelpers.ts"),
          path.join(wsSrc, "workspace/conversation/useMessageEditRichEditor.ts"),
          path.join(wsSrc, "engines/markdown/MarkdownView.tsx"),
          path.join(wsSrc, "workspace/conversation/ToolOutputViews.tsx"),
          path.join(wsSrc, "workspace/reader/MobileReaderOverlay.tsx"),
          path.join(wsSrc, "workspace/WorkspaceApp.tsx"),
        ],
        include: [
          "react",
          "react-dom",
          "react-dom/client",
          "react/jsx-runtime",
          "use-sync-external-store/shim",
          "marked",
          "dompurify",
          "clsx",
          "tailwind-merge",
          "class-variance-authority",
          "zustand",
          "zustand/react",
        ],
        holdUntilCrawlEnd: true,
      },
      server: {
        middlewareMode: true,
        ws: false,
        fs: { allow: [REPO_ROOT] },
      },
      appType: "custom",
      logLevel: "error",
    });

    server = http.createServer(async (req, res) => {
      const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
      if (pathname === "/__clipboard_test_host.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>Clipboard Pipeline Regression Host</title>
  <style>
    html, body, #test-root { height: 100%; margin: 0; }
    .messages-shell, [role="log"] { display: block; height: 600px; min-height: 400px; overflow: auto; }
  </style>
</head>
<body><div id="test-root"></div></body>
</html>`);
        return;
      }
      const relHarness = pathname.replace(/^\/+/, "");
      if (
        relHarness &&
        !relHarness.startsWith("src/") &&
        !relHarness.startsWith("node_modules/") &&
        !relHarness.startsWith("@") &&
        !relHarness.startsWith("__")
      ) {
        const candidate = path.resolve(HARNESS_ASSET_ROOT, relHarness);
        const relCheck = path.relative(HARNESS_ASSET_ROOT, candidate);
        if (relCheck && !relCheck.startsWith("..") && !path.isAbsolute(relCheck) && existsSync(candidate) && statSync(candidate).isFile()) {
          await serveHarnessStaticAsset(res, pathname, { assetRoot: HARNESS_ASSET_ROOT });
          return;
        }
      }
      vite.middlewares(req, res, () => {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`Not Found: ${pathname}`);
      });
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    browser = await launchHeadlessBrowser(exe, { prefix: "elves-clipboard-reg-", windowSize: "1280,860" });
    // 冷缓存整图预热：经真实浏览器拉齐虚拟桥全部传递依赖并等待 Vite 依赖优化收敛，根治首个浏览器用例命中 HTTP 504 (Outdated Optimize Dep)。
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await browser.cdp.navigateAndWaitLoad(`${baseUrl}/__clipboard_test_host.html`);
      const warmed = await browser.cdp.eval(`(async () => {
        try {
          await import(${JSON.stringify(VIRTUAL_BRIDGE_URL)});
          return { ok: true, err: "" };
        } catch (err) {
          return { ok: false, err: String(err?.stack || err) };
        }
      })()`);
      if (warmed?.ok) break;
      if (attempt === 3) {
        assert.fail(`UNMEASURED: 预热 Vite 虚拟测试桥失败：${warmed?.err || "unknown"}`);
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }

    sharedViteBrowser = {
      baseUrl,
      cdp: browser.cdp,
      async openFreshHost() {
        await browser.cdp.navigateAndWaitLoad(`${baseUrl}/__clipboard_test_host.html`);
        try {
          await waitForPageCondition(browser.cdp, 'Boolean(document.getElementById("test-root"))', { timeoutMs: 8000 });
        } catch (err) {
          assert.fail(`UNMEASURED: 等待 #test-root 挂载超时：${err instanceof Error ? err.message : String(err)}`);
        }
      },
      async close() {
        try {
          await browser.close();
        } finally {
          try {
            await new Promise(resolve => server.close(resolve));
          } finally {
            try {
              await vite.close();
            } finally {
              rmSync(cacheDir, { recursive: true, force: true });
            }
          }
        }
      },
    };
    return sharedViteBrowser;
  } catch (err) {
    try {
      await browser?.close();
    } catch {}
    try {
      if (server?.listening) await new Promise(resolve => server.close(resolve));
    } catch {}
    try {
      await vite?.close();
    } catch {}
    try {
      rmSync(cacheDir, { recursive: true, force: true });
    } catch {}
    throw err;
  }
}

test.after(async () => {
  if (sharedViteBrowser) {
    const target = sharedViteBrowser;
    sharedViteBrowser = null;
    await target.close();
  }
});

// =============================================================================
// [Stage1] 基础契约、HTTP 降级、四处去重与编译期品牌隔离
// =============================================================================

test("[Stage1] T1-A 统一剪贴板判别联合与运行期非法 HTML 剥离", async () => {
  const clipboardLib = await importWorkspaceModule("packages/elves-ui/src/lib/clipboard.ts");
  if (!clipboardLib) {
    assert.fail("UNMEASURED: 未能加载 packages/elves-ui/src/lib/clipboard.ts");
  }

  assert.equal(typeof clipboardLib.isElvesClipboardHtml, "function", "必须导出 isElvesClipboardHtml");
  assert.equal(typeof clipboardLib.mintClipboardHtml, "function", "必须导出 mintClipboardHtml");
  assert.equal(typeof clipboardLib.writeClipboard, "function", "必须导出 writeClipboard");

  // 1) 白名单仅放行真实 <span ...> 开标签属性位的 Elves 行内芯片标记
  const validChips = [
    '<span class="inline-skill" data-elves-skill="1" data-skill-path="p">Review</span>',
    '<span class="inline-file" data-elves-file-mention="1" data-file-mention-path="src/a.ts">a.ts</span>',
    '<span class="inline-quote" data-elves-inline-quote="1" data-inline-quote-text="hi">hi</span>',
    '<span class="inline-goal" data-elves-goal="1">目标</span>',
    '<span class="inline-scheduled" data-elves-scheduled="1" data-scheduled-at-ms="1900000000000">定时</span>',
    '<span class="inline-compact" data-elves-compact="1">压缩</span>',
    '<span data-skill-path="codex:/a">s</span>',
    '<span data-file-mention-path="README.md">README.md</span>',
    '<span data-inline-quote-text="片段">片段</span>',
    '<span title="a>b" data-elves-goal="1">目标</span>',
    '<!--StartFragment--><span class="inline-skill" data-elves-skill="1" data-skill-path="p">Review</span><!--EndFragment-->',
    '<![CDATA[meta]]><span data-elves-goal="1">目标</span>',
    '<!DOCTYPE html><span data-elves-goal="1">目标</span>',
    '<?xml version="1.0"?><span data-elves-goal="1">目标</span>',
    '<script>const a = 1;</script><span data-elves-goal="1">目标</span>',
    '<style>body{}</style><span data-elves-goal="1">目标</span>',
    '<textarea>plain</textarea><span data-elves-goal="1">目标</span>',
    '<title>doc</title><span data-elves-goal="1">目标</span>',
  ];
  for (const sample of validChips) {
    assert.equal(clipboardLib.isElvesClipboardHtml(sample), true, `合法芯片 HTML 必须放行：${sample}`);
    assert.equal(clipboardLib.mintClipboardHtml(sample), sample, `mintClipboardHtml 必须保留合法芯片 HTML：${sample}`);
  }

  // B-1 子进程超时保护：畸形孤立 "/" 必须在 O(N) 内结束，严禁死循环挂死主线程
  const b1SlashCases = [
    { input: "<span / >", expected: false },
    { input: "<span /a>", expected: false },
    { input: "<span a/b>", expected: false },
    { input: '<span class="x" / data-elves-goal="1">', expected: true },
    { input: `<span ${"/".repeat(20000)}>`, expected: false },
    { input: '<span class="x" /> data-elves-goal="1">', expected: false },
    { input: '<span / data-elves-goal="1"', expected: false },
    { input: '<span ///="///">', expected: false },
  ];
  const b1ProbeScript =
    'import { readFileSync } from "node:fs";' +
    'import { importWorkspaceModule } from "./scripts/workspace-ts-test-loader.mjs";' +
    'const { isElvesClipboardHtml } = await importWorkspaceModule("packages/elves-ui/src/lib/clipboard.ts");' +
    'const cases = JSON.parse(readFileSync(0, "utf8"));' +
    "process.stdout.write(JSON.stringify(cases.map(c => ({ preview: c.input.slice(0, 64), expected: c.expected, actual: isElvesClipboardHtml(c.input) }))));";
  const b1Res = spawnHiddenSync(process.execPath, ["--input-type=module", "-e", b1ProbeScript], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    input: JSON.stringify(b1SlashCases),
    timeout: 4000,
    killSignal: "SIGKILL",
  });
  if (b1Res.error?.code === "ETIMEDOUT" || b1Res.signal === "SIGKILL") {
    assert.fail("B-1 复现失败：isElvesClipboardHtml 遇到 <span ...> 内孤立 '/' 发生死循环超时（>4000ms）");
  }
  if (b1Res.status !== 0) {
    assert.fail(`UNMEASURED: B-1 子进程探针异常退出（status=${b1Res.status}）：${b1Res.stderr || b1Res.stdout}`);
  }
  const b1Results = JSON.parse(b1Res.stdout || "[]");
  assert.equal(b1Results.length, b1SlashCases.length, "UNMEASURED: B-1 子进程返回条数不完整");
  for (const item of b1Results) {
    assert.equal(item.actual, item.expected, `B-1 孤立 '/' 用例结果不符：${item.preview}`);
  }

  // M1 + B-2 精确负例：纯展示 data-skill-name、伪造属性、属性值文本、注释/CDATA/DOCTYPE/PI 与原始文本元素内假芯片一律拒绝
  const invalidMarkups = [
    "text",
    "typescript",
    "sql",
    "<pre><code>x</code></pre>",
    '<div data-elves-skill="1">x</div>',
    '<span class="message-skill-reference" data-skill-name="demo" title="/skills/demo">demo</span>',
    '<span data-fake-data-elves-skill="1">x</span>',
    '<span x-data-skill-path="1">x</span>',
    '<span title="a data-elves-goal=1">x</span>',
    '<span title="a>b data-elves-goal=1">x</span>',
    '<div title="<span data-elves-goal=1"></div>',
    '</div title="<span data-elves-goal=1>">',
    '<span data-elves-goal="1"',
    '<!-- <span data-elves-goal="1">目标</span> -->',
    '<!-- <span data-elves-goal="1">目标</span>',
    '<![CDATA[<span data-elves-goal="1">目标</span>]]>',
    '<![CDATA[<span data-elves-goal="1">目标</span>',
    "<!DOCTYPE html \"<span data-elves-goal='1'>\">",
    '<!DOCTYPE <span data-elves-goal="1">>',
    '<?xml version="1.0" <span data-elves-goal="1"> ?>',
    '<?pi > <span data-elves-goal="1"> ?>',
    '<?pi <span data-elves-goal="1">',
    '<script>const s = "<span data-elves-goal=\\"1\\">目标</span>";</script>',
    '<SCRIPT type="text/javascript"><span data-elves-goal="1"></SCRIPT >',
    '<script>const s = "</scripting><span data-elves-goal=\\"1\\">";</script>',
    '<script><span data-elves-goal="1">',
    '<style>.a::after { content: "<span data-elves-goal=\\"1\\">"; }</style>',
    '<style><span data-elves-goal="1">',
    '<textarea><span data-elves-goal="1">目标</span></textarea>',
    '<textarea><span data-elves-goal="1">',
    '<title><span data-elves-goal="1">目标</span></title>',
    '<title><span data-elves-goal="1">',
    "",
    null,
    undefined,
    123,
  ];
  for (const sample of invalidMarkups) {
    assert.equal(clipboardLib.isElvesClipboardHtml(sample), false, `非法内容必须被拒绝：${String(sample)}`);
    assert.equal(clipboardLib.mintClipboardHtml(sample), null, `mintClipboardHtml 必须拒绝非法内容：${String(sample)}`);
  }

  await withMockClipboardApi(async records => {
    // 2) kind: "plain" 严格只写 ["text/plain"]；空串直接返回 false 且不触发写入
    const emptyPlain = await clipboardLib.writeClipboard({ kind: "plain", text: "" }, { silent: true });
    assert.equal(emptyPlain, false, 'kind: "plain" 空串必须直接返回 false');
    assert.equal(records.length, 0, 'kind: "plain" 空串不得写入剪贴板');

    const okPlain = await clipboardLib.writeClipboard({ kind: "plain", text: "const x = 1;\nconst y = 2;" }, { silent: true });
    assert.equal(okPlain, true);
    assert.deepEqual(records.at(-1), {
      via: "writeText",
      types: ["text/plain"],
      plain: "const x = 1;\nconst y = 2;",
      html: null,
    });

    // 3) kind: "elves-rich" 同时写 ["text/plain", "text/html"]，且兼容 plain === "" 的单独 goalBadge
    const skillHtml = clipboardLib.mintClipboardHtml('<span class="inline-skill" data-elves-skill="1" data-skill-path="p">Review</span>');
    assert.ok(skillHtml);
    const okRich = await clipboardLib.writeClipboard({ kind: "elves-rich", plain: "/review", html: skillHtml }, { silent: true });
    assert.equal(okRich, true);
    assert.deepEqual(records.at(-1), {
      via: "write",
      types: ["text/plain", "text/html"],
      plain: "/review",
      html: skillHtml,
    });

    const goalHtml = clipboardLib.mintClipboardHtml('<span class="inline-goal" data-elves-goal="1">目标</span>');
    assert.ok(goalHtml);
    const okGoalOnly = await clipboardLib.writeClipboard({ kind: "elves-rich", plain: "", html: goalHtml }, { silent: true });
    assert.equal(okGoalOnly, true, '单独 goalBadge（plain === ""）必须允许富写入');
    assert.deepEqual(records.at(-1), {
      via: "write",
      types: ["text/plain", "text/html"],
      plain: "",
      html: goalHtml,
    });

    // 4) 非类型化调用误传非法 html（writeClipboard 与 copyRichContent）：运行期自动剥离，严格仅写 ["text/plain"]
    const okStrippedWrite = await clipboardLib.writeClipboard({ kind: "elves-rich", plain: "echo hello", html: "bash" }, { silent: true });
    assert.equal(okStrippedWrite, true);
    assert.deepEqual(records.at(-1), {
      via: "writeText",
      types: ["text/plain"],
      plain: "echo hello",
      html: null,
    });

    const okStrippedRich = await clipboardLib.copyRichContent({ plain: "SELECT 1;", html: "sql" }, { silent: true });
    assert.equal(okStrippedRich, true);
    assert.deepEqual(records.at(-1), {
      via: "writeText",
      types: ["text/plain"],
      plain: "SELECT 1;",
      html: null,
    });
  });

  // 5) M2 回退链：kind: "plain" writeText reject 回退 execCommand；kind: "elves-rich" execCommand 抛 SecurityError 或缺 remove 不穿透跳过 writeText(plain) 兜底
  await withMockClipboardApi({ rejectWriteText: true }, async () => {
    await withMockHttpExecCommandEnv({ keepNavigator: true, execResult: true }, async state => {
      const okFallback = await clipboardLib.writeClipboard({ kind: "plain", text: "plain-fallback" }, { silent: true });
      assert.equal(okFallback, true, 'kind: "plain" writeText reject 时必须回退尝试 writeViaExecCommand');
      assert.deepEqual(state.execCalls, ["copy"]);
      assert.deepEqual(state.copyEvents, ["elves-copy"]);
    });
  });

  const validSkillHtml = clipboardLib.mintClipboardHtml('<span class="inline-skill" data-elves-skill="1" data-skill-path="p">Review</span>');
  assert.ok(validSkillHtml);
  await withMockClipboardApi({ rejectWrite: true }, async records => {
    await withMockHttpExecCommandEnv({ keepNavigator: true, execThrows: new DOMException("blocked", "SecurityError") }, async () => {
      const okPlainAfterThrow = await clipboardLib.writeClipboard({ kind: "elves-rich", plain: "/review", html: validSkillHtml }, { silent: true });
      assert.equal(okPlainAfterThrow, true, "execCommand 抛 SecurityError 不得穿透跳过 navigator.clipboard.writeText(plain) 兜底");
      assert.deepEqual(records.at(-1), {
        via: "writeText",
        types: ["text/plain"],
        plain: "/review",
        html: null,
      });
    });

    await withMockHttpExecCommandEnv({ keepNavigator: true, execResult: false, minimalTextarea: true, omitRemove: true }, async () => {
      const okPlainNoRemove = await clipboardLib.writeClipboard({ kind: "elves-rich", plain: "/review-2", html: validSkillHtml }, { silent: true });
      assert.equal(okPlainNoRemove, true, "最小化假节点缺少 remove 方法不得抛错中断 writeText(plain) 兜底");
      assert.equal(records.at(-1)?.plain, "/review-2");
    });
  });
});

test("[Stage1] T4-A HTTP 非安全上下文双格式 execCommand 降级与四处收口一致性", async () => {
  const uiPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "packages/elves-ui/package.json"), "utf8"));
  assert.equal(uiPkg.exports?.["./lib/clipboard"], "./src/lib/clipboard.ts", "packages/elves-ui/package.json 必须导出 ./lib/clipboard");

  const clipboardLib = await importWorkspaceModule("packages/elves-ui/src/lib/clipboard.ts");
  const runtimeBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/runtimeBridge.ts");
  const sidebarListMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/list.ts");
  const managementUtilsMod = await importWorkspaceModule("apps/elves-management/src/lib/utils.ts");
  if (!clipboardLib || !runtimeBridgeMod || !sidebarListMod || !managementUtilsMod) {
    assert.fail("UNMEASURED: 未能加载 Stage 1 剪贴板收口相关模块");
  }
  assert.equal(typeof clipboardLib.writeClipboard, "function", "必须导出 writeClipboard");

  const notices = [];
  clipboardLib.setClipboardNotifier((msg, isError) => notices.push({ msg, isError }));
  try {
    // 1) @elves/ui/lib/clipboard：HTTP 纯文本、双格式芯片、空 plain 单独 goalBadge（S3）与四处收口
    await withMockHttpExecCommandEnv({ execResult: true }, async state => {
      const okPlain = await clipboardLib.writeClipboard({ kind: "plain", text: "plain-http" }, { silent: true });
      assert.equal(okPlain, true);
      const field = state.createdTextareas.at(-1);
      assert.equal(field.value, "plain-http");
      assert.equal(field.readOnly, true);
      assert.equal(field.style.fontSize, "16px", "临时 textarea 必须设 font-size: 16px 防 iOS 缩放");
      assert.equal(field.attrs.get("aria-hidden"), "true");
      assert.equal(field.parentElement, null, "复制后必须清理临时 textarea");
      assert.deepEqual(state.previousActive.focusCalls.at(-1), { preventScroll: true }, "必须恢复原焦点且 preventScroll: true");
      assert.deepEqual(state.copyEvents, ["elves-copy"]);

      const chipHtml = clipboardLib.mintClipboardHtml('<span class="inline-file" data-elves-file-mention="1" data-file-mention-path="src/a.ts">a.ts</span>');
      assert.ok(chipHtml);
      const okRich = await clipboardLib.writeClipboard({ kind: "elves-rich", plain: "@src/a.ts", html: chipHtml }, { silent: true });
      assert.equal(okRich, true);
      const lastClip = state.clipboardDataRecords.at(-1);
      assert.equal(lastClip.defaultPrevented, true, "富芯片 HTTP 降级必须在 copy 事件调用 preventDefault()");
      assert.equal(lastClip.data["text/plain"], "@src/a.ts");
      assert.equal(lastClip.data["text/html"], chipHtml);
      assert.equal(state.copyEvents.length, 2);

      // S3：HTTP 下 plain === "" 单独 goalBadge 双格式复制成功且写入空 plain（而非占位单空格 " "）
      const goalHtml = clipboardLib.mintClipboardHtml('<span class="inline-goal" data-elves-goal="1">目标</span>');
      assert.ok(goalHtml);
      const okGoalHttp = await clipboardLib.writeClipboard({ kind: "elves-rich", plain: "", html: goalHtml }, { silent: true });
      assert.equal(okGoalHttp, true, 'HTTP 下 plain === "" 的单独 goalBadge 在 copy 事件成功后必须返回 true');
      const goalClip = state.clipboardDataRecords.at(-1);
      assert.equal(goalClip.defaultPrevented, true);
      assert.equal(goalClip.data["text/plain"], "", '单独 goalBadge 的 text/plain 必须为空串而非占位空格 " "');
      assert.equal(goalClip.data["text/html"], goalHtml);
      assert.equal(state.copyEvents.length, 3);

      // 2) settings/runtimeBridge 默认 copyText
      const bridge = runtimeBridgeMod.createNoopSettingsRuntimeBridge();
      const bridgeOk = await bridge.hostActions.copyText("bridge-http");
      assert.equal(bridgeOk, true);
      assert.equal(state.copyEvents.length, 4);
      assert.equal(state.createdTextareas.at(-1).style.fontSize, "16px");
      assert.equal(state.createdTextareas.at(-1).parentElement, null);
      assert.deepEqual(state.previousActive.focusCalls.at(-1), { preventScroll: true });

      // 3) protocol/sidebar/list 默认 copyText
      const sidebarHooks = sidebarListMod.createWorkspaceSidebarListPriorityHostHooks();
      const sidebarOk = await sidebarHooks.copyText("sidebar-http");
      assert.equal(sidebarOk, true, "protocol/sidebar/list 在 HTTP 无 navigator.clipboard 时必须走共享 execCommand 降级");
      assert.equal(state.copyEvents.length, 5);
      assert.equal(state.createdTextareas.at(-1).parentElement, null);

      // 4) apps/elves-management/src/lib/utils.copyToClipboard（含 S1 空串向后兼容）
      await managementUtilsMod.copyToClipboard("");
      assert.equal(state.copyEvents.length, 5, "copyToClipboard 空串须静默返回不抛错、不触发写入（S1）");
      await managementUtilsMod.copyToClipboard("mgr-http");
      assert.equal(state.copyEvents.length, 6, "elves-management copyToClipboard 必须复用共享实现并派发 elves-copy");
      assert.equal(state.createdTextareas.at(-1).style.fontSize, "16px");
      assert.equal(state.createdTextareas.at(-1).parentElement, null);
    });

    // 5) M2 防占位空格污染：plain === "" 单独 goalBadge 若 copy 事件未触发或 setData 抛错，必须返回 false（禁止把 " " 当成功复制）
    const goalHtml = clipboardLib.mintClipboardHtml('<span class="inline-goal" data-elves-goal="1">目标</span>');
    assert.ok(goalHtml);
    await withMockHttpExecCommandEnv({ execResult: true, fireCopyEvent: false }, async state => {
      const noCopyEvent = await clipboardLib.writeClipboard({ kind: "elves-rich", plain: "", html: goalHtml }, { silent: true });
      assert.equal(noCopyEvent, false, "copy 事件未触发时禁止将占位单空格视为富芯片复制成功");
      assert.equal(state.copyEvents.length, 0);
    });
    await withMockHttpExecCommandEnv({ execResult: true, setDataThrows: true }, async state => {
      const setDataFailed = await clipboardLib.writeClipboard({ kind: "elves-rich", plain: "", html: goalHtml }, { silent: true });
      assert.equal(setDataFailed, false, "clipboardData.setData 抛错时禁止将占位单空格视为富芯片复制成功");
      assert.equal(state.copyEvents.length, 0);
      assert.equal(
        state.clipboardDataRecords.at(-1)?.defaultPrevented,
        true,
        "setData 抛错时对空 plain 占位单空格必须仍调用 preventDefault() 防止单空格覆盖系统剪贴板",
      );
    });

    // 6) M2 失联焦点不恢复：previous.isConnected === false 时不调用 previous.focus
    await withMockHttpExecCommandEnv({ execResult: true, previousDisconnected: true }, async state => {
      const okDisconnected = await clipboardLib.copyText("disconnected-focus", { silent: true });
      assert.equal(okDisconnected, true);
      assert.equal(state.previousActive.focusCalls.length, 0, "已脱离 DOM 的原焦点节点不得调用 focus");
    });

    // 7) 失败分支：{ silent: true } 且未传 notify 时不弹默认错误 Toast；显式 notify 或非 silent 正常通知
    await withMockHttpExecCommandEnv({ execResult: false }, async state => {
      notices.length = 0;
      const silentFail = await clipboardLib.copyText("fail-silent", { silent: true });
      assert.equal(silentFail, false);
      assert.equal(notices.length, 0, "{ silent: true } 且未传 notify 时失败分支不得触发默认错误 Toast");

      const customNotices = [];
      const customFail = await clipboardLib.copyText("fail-custom", { silent: true, notify: (m, e) => customNotices.push({ m, e }) });
      assert.equal(customFail, false);
      assert.equal(customNotices.length, 1);
      assert.equal(customNotices[0].e, true);

      const defaultFail = await clipboardLib.copyText("fail-default");
      assert.equal(defaultFail, false);
      assert.equal(notices.length, 1);
      assert.equal(notices[0].isError, true);

      notices.length = 0;
      await assert.rejects(managementUtilsMod.copyToClipboard("mgr-fail"), /复制失败，请手动选择文本复制。/);
      assert.equal(notices.length, 0, "copyToClipboard 失败抛错时不得重复弹出默认 Toast");
      assert.equal(state.createdTextareas.at(-1).parentElement, null);
    });

    // 8) 最小化假节点兼容（缺 setAttribute / addEventListener / focus / setSelectionRange / remove）
    await withMockHttpExecCommandEnv({ execResult: true, minimalTextarea: true, omitRemove: true }, async state => {
      const okMinimal = await clipboardLib.copyText("minimal-dom", { silent: true });
      assert.equal(okMinimal, true, "缺少扩展 DOM 方法与 remove 的最小化假节点不得抛异常");
      assert.equal(state.createdTextareas.at(-1).selected, true);
    });

    // 9) S3：通过 Node 原生 ESM Loader 真实加载 useRemoteAccessActions.ts（严禁剥离 import 的 new Function），
    //    仅桩化 @elves/ui（TSX 桶）与 react，让 @elves/ui/lib/clipboard 走真实 packages/elves-ui/src/lib/clipboard.ts！
    ensureWorkspaceTsHooks();
    const remoteToasts = [];
    globalThis.__UI038_REMOTE_TOASTS__ = remoteToasts;
    const remoteActionsAbs = path.join(REPO_ROOT, "apps/elves-workspace/src/pages/remote-access/useRemoteAccessActions.ts");
    const remoteDirUrl = pathToFileURL(path.dirname(remoteActionsAbs)).href;
    const stubHook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (context.parentURL?.startsWith(remoteDirUrl)) {
          if (specifier === "@elves/ui") {
            return {
              shortCircuit: true,
              url: "data:text/javascript,export function showToast(msg, opts){ globalThis.__UI038_REMOTE_TOASTS__?.push({ msg, opts }); }",
            };
          }
          if (specifier === "react") {
            return {
              shortCircuit: true,
              url: "data:text/javascript,export const useCallback = fn => fn; export const useEffect = () => {}; export const useMemo = fn => fn(); export const useRef = v => ({ current: v }); export const useState = v => [typeof v === 'function' ? v() : v, () => {}];",
            };
          }
        }
        return nextResolve(specifier, context);
      },
    });
    try {
      const remoteActionsMod = await import(`${pathToFileURL(remoteActionsAbs).href}?ui038-real-esm=${Date.now()}`);
      assert.equal(typeof remoteActionsMod.useRemoteAccessActions, "function", "必须真实加载 useRemoteAccessActions 模块");
      const actions = remoteActionsMod.useRemoteAccessActions({
        adapter: {},
        state: {
          refs: { mountedRef: { current: true } },
          settings: {},
          setPrimaryFeedback() {},
        },
      });
      await withMockHttpExecCommandEnv({ execResult: true }, async state => {
        await actions.handleCopyText("https://remote.example.invalid", "status");
        assert.deepEqual(
          state.copyEvents,
          ["elves-copy"],
          "useRemoteAccessActions 未传 onCopyText 时在 HTTP 下必须经真实 @elves/ui/lib/clipboard 复制并派发 elves-copy",
        );
        assert.equal(remoteToasts.at(-1)?.opts?.variant, "success");
      });
    } finally {
      stubHook.deregister();
      delete globalThis.__UI038_REMOTE_TOASTS__;
    }

    // 10) 静态确认 4 处旧重复实现已彻底删除（剔除注释仅校验代码体）
    const stripComments = src => src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    const remoteCode = stripComments(readFileSync(remoteActionsAbs, "utf8"));
    const bridgeCode = stripComments(readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/runtimeBridge.ts"), "utf8"));
    const sidebarCode = stripComments(readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/protocol/sidebar/list.ts"), "utf8"));
    const mgmtUtilsCode = stripComments(readFileSync(path.join(REPO_ROOT, "apps/elves-management/src/lib/utils.ts"), "utf8"));
    assert.doesNotMatch(remoteCode, /\bfunction\s+writeClipboardText\b/, "useRemoteAccessActions.ts 必须删除重复的 writeClipboardText");
    assert.match(remoteCode, /from\s+["']@elves\/ui\/lib\/clipboard["']/, "useRemoteAccessActions.ts 必须从 @elves/ui/lib/clipboard 导入");
    assert.doesNotMatch(bridgeCode, /execCommand\(["']copy["']\)/, "runtimeBridge.ts 必须删除手写 execCommand");
    assert.match(bridgeCode, /from\s+["']@elves\/ui\/lib\/clipboard["']/, "runtimeBridge.ts 必须从 @elves/ui/lib/clipboard 导入");
    assert.doesNotMatch(sidebarCode, /\bconst\s+writeClipboard\b/, "protocol/sidebar/list.ts 必须删除同名局部 writeClipboard");
    assert.match(sidebarCode, /from\s+["']@elves\/ui\/lib\/clipboard["']/, "protocol/sidebar/list.ts 必须从 @elves/ui/lib/clipboard 导入");
    assert.doesNotMatch(mgmtUtilsCode, /execCommand\(["']copy["']\)/, "apps/elves-management/src/lib/utils.ts 必须删除手写 execCommand");
    assert.match(mgmtUtilsCode, /from\s+["']@elves\/ui\/lib\/clipboard["']/, "apps/elves-management/src/lib/utils.ts 必须从 @elves/ui/lib/clipboard 导入");
  } finally {
    clipboardLib.setClipboardNotifier(null);
  }
});

test("[Stage1] T6-A ClipboardHtml 编译期品牌隔离（TS2322）", () => {
  withTempTscWorkdir("ui038-brand-tsc-", ({ tscEntry, tmpDir }) => {
    const negPath = path.join(tmpDir, "negative.ts");
    const posPath = path.join(tmpDir, "positive.ts");
    const negTsconfig = path.join(tmpDir, "tsconfig.neg.json");
    const posTsconfig = path.join(tmpDir, "tsconfig.pos.json");

    writeFileSync(
      negPath,
      [
        'import { writeClipboard, type ClipboardHtml } from "../../packages/elves-ui/src/lib/clipboard";',
        'const lang: string = "typescript";',
        "const badBrand: ClipboardHtml = lang;",
        'void writeClipboard({ kind: "elves-rich", plain: "const x = 1;", html: lang });',
        "void badBrand;",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      posPath,
      [
        'import { mintClipboardHtml, writeClipboard } from "../../packages/elves-ui/src/lib/clipboard";',
        "const minted = mintClipboardHtml('<span data-elves-goal=\"1\">目标</span>');",
        "if (minted) {",
        '  void writeClipboard({ kind: "elves-rich", plain: "", html: minted });',
        "}",
        'void writeClipboard({ kind: "plain", text: "const x = 1;" });',
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(negTsconfig, JSON.stringify({ extends: "../../packages/elves-ui/tsconfig.json", include: ["./negative.ts"] }, null, 2), "utf8");
    writeFileSync(posTsconfig, JSON.stringify({ extends: "../../packages/elves-ui/tsconfig.json", include: ["./positive.ts"] }, null, 2), "utf8");

    const posRes = spawnHiddenSync(process.execPath, [tscEntry, "--noEmit", "-p", posTsconfig], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const posOut = `${posRes.stdout || ""}\n${posRes.stderr || ""}`.trim();
    assert.equal(posRes.status, 0, `ClipboardHtml 合法正例必须 0 报错通过，实际输出：\n${posOut}`);

    const negRes = spawnHiddenSync(process.execPath, [tscEntry, "--noEmit", "-p", negTsconfig], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const negOut = `${negRes.stdout || ""}\n${negRes.stderr || ""}`.trim();
    assert.notEqual(negRes.status, 0, "裸 string 赋给 ClipboardHtml 或传给 writeClipboard 必须编译失败");
    const ts2322Matches = negOut.match(/TS2322/g) ?? [];
    assert.ok(ts2322Matches.length >= 2, `必须至少触发 2 处 TS2322（变量赋值与 writeClipboard 载荷），实际输出：\n${negOut}`);
  });
});

// =============================================================================
// [Stage2] 工作区统一复制命令、真实渲染嵌套代码块委托、多面板契约、CommandShellBlock 与类型收紧锁
// =============================================================================

test("[Stage2] T1-B 工作区 copyCode 代码块复制 MIME 纯净度", async () => {
  const commandsFile = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/clipboard/workspaceCopyCommands.ts");
  if (!existsSync(commandsFile)) {
    assert.fail("Stage2 pending: workspaceCopyCommands.ts 尚未创建");
  }
  const commandsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/clipboard/workspaceCopyCommands.ts");
  if (typeof commandsMod.createWorkspaceCopyCommands !== "function") {
    assert.fail("UNMEASURED: workspaceCopyCommands.ts 已存在但未导出 createWorkspaceCopyCommands");
  }

  const notices = [];
  const commands = commandsMod.createWorkspaceCopyCommands({
    notify: (msg, isError) => notices.push({ msg, isError: Boolean(isError) }),
  });

  await withMockClipboardApi(async records => {
    await commands.copyCode("line1\nline2", "text");
    await commands.copyCode("const a: number = 1;", "typescript");
    await commands.copyCode("echo ok", "bash");
    await commands.copyCode("plain block", "");
    await commands.copyCode("graph TD\n  A --> B", "mermaid");

    assert.equal(records.length, 5);
    for (const rec of records) {
      assert.deepEqual(rec.types, ["text/plain"], `copyCode 必须严格只写 ["text/plain"]，实际：${JSON.stringify(rec)}`);
      assert.equal(rec.html, null);
    }
    assert.equal(records[0].plain, "line1\nline2");
    assert.equal(records[4].plain, "graph TD\n  A --> B");

    // 校验 write 对 JS 绕过传入非法 HTML 且 plain 为空时静默返回 false，不误弹“无法复制”错误通知
    notices.length = 0;
    const invalidEmptyOk = await commands.write({ kind: "elves-rich", plain: "", html: "not-a-chip" });
    assert.equal(invalidEmptyOk, false);
    assert.equal(notices.length, 0, "非法 HTML 且 plain 为空时 write 不得误弹剪贴板故障提示");
  });

  // 真实挂载顶层围栏代码块 CodeBlockView（MarkdownView.tsx），验证 text/typescript/mermaid 点击复制写 ["text/plain"] 及 HTTP 无回调兜底
  const browser = await ensureSharedViteBrowser();
  await browser.openFreshHost();
  const topCodeRes = await browser.cdp.eval(`(async () => {
    let bridge;
    try {
      bridge = await import("/__clipboard_test_bridge.ts");
    } catch (err) {
      return { unmeasured: "加载顶层 CodeBlockView 测试桥失败: " + String(err?.stack || err) };
    }
    const { React, createRoot, MarkdownView, installMockBrowserClipboard } = bridge;
    const cmdMod = await import("/src/workspace/clipboard/workspaceCopyCommands.ts");
    const cmds = cmdMod.createWorkspaceCopyCommands({ notify() {} });
    const mockClip = installMockBrowserClipboard();
    const records = mockClip.records;
    const origExec = document.execCommand;
    const topMd = [
      "\`\`\`text",
      "top-line-1",
      "top-line-2",
      "\`\`\`",
      "",
      "\`\`\`typescript",
      "const topTs: number = 42;",
      "\`\`\`",
      "",
      "\`\`\`mermaid",
      "graph TD",
      "  A --> B",
      "\`\`\`",
    ].join("\\n");
    let wrapToggleSignals = 0;
    const mountEl = document.getElementById("test-root");
    const root = createRoot(mountEl);
    try {
      root.render(
        React.createElement(MarkdownView, {
          text: topMd,
          streaming: false,
          onCopyCode: cmds.copyCode,
          onMermaidModeToggle() {
            wrapToggleSignals += 1;
          },
        }),
      );
      const dl1 = Date.now() + 4000;
      while (Date.now() < dl1 && mountEl.querySelectorAll(".code-block > .code-header button.copy-code").length < 3) {
        await new Promise(r => setTimeout(r, 20));
      }
      const topButtons = [...mountEl.querySelectorAll(".code-block > .code-header button.copy-code")];
      if (topButtons.length !== 3) {
        return { unmeasured: "顶层 CodeBlockView 未渲染出 3 个复制按钮，实际=" + topButtons.length };
      }
      const topBlocks = [...mountEl.querySelectorAll(".code-block")];
      const wrapCheck = topBlocks.map(block => {
        const header = block.querySelector(":scope > .code-header");
        const wrapBtn = header?.querySelector("button.code-wrap-toggle") ?? null;
        const copyBtn = header?.querySelector("button.copy-code") ?? null;
        const isMermaid = block.classList.contains("mermaid-block");
        const leftOfCopy = Boolean(wrapBtn && copyBtn && wrapBtn.nextElementSibling === copyBtn);
        return {
          isMermaid,
          hasWrapBtn: Boolean(wrapBtn),
          leftOfCopy,
          ariaLabel: wrapBtn?.getAttribute("aria-label") ?? null,
          title: wrapBtn?.getAttribute("title") ?? null,
          ariaPressedBefore: wrapBtn?.getAttribute("aria-pressed") ?? null,
          hasSvgIcon: Boolean(wrapBtn?.querySelector("svg")),
        };
      });
      for (const btn of topButtons) btn.click();
      await new Promise(r => setTimeout(r, 40));

      // OPT-047：仅切换第 1 个非 Mermaid 块的换行状态，验证单块隔离、计算样式、非吸收信号与折行态原样复制
      const firstWrapBtn = topBlocks[0]?.querySelector(":scope > .code-header button.code-wrap-toggle") ?? null;
      const firstPre = topBlocks[0]?.querySelector("pre") ?? null;
      const secondPre = topBlocks[1]?.querySelector("pre") ?? null;
      let wrapBehavior = null;
      if (firstWrapBtn && firstPre && secondPre) {
        firstWrapBtn.click();
        await new Promise(r => setTimeout(r, 30));
        topButtons[0].click();
        await new Promise(r => setTimeout(r, 40));
        const afterOn = {
          firstWrappedClass: topBlocks[0].classList.contains("is-wrapped"),
          secondWrappedClass: topBlocks[1].classList.contains("is-wrapped"),
          firstAriaPressed: firstWrapBtn.getAttribute("aria-pressed"),
          secondAriaPressed: topBlocks[1].querySelector("button.code-wrap-toggle")?.getAttribute("aria-pressed") ?? null,
          firstWhiteSpace: getComputedStyle(firstPre).whiteSpace,
          secondWhiteSpace: getComputedStyle(secondPre).whiteSpace,
        };
        firstWrapBtn.click();
        await new Promise(r => setTimeout(r, 30));
        const afterOff = {
          firstWrappedClass: topBlocks[0].classList.contains("is-wrapped"),
          firstAriaPressed: firstWrapBtn.getAttribute("aria-pressed"),
          firstWhiteSpace: getComputedStyle(firstPre).whiteSpace,
        };
        wrapBehavior = { afterOn, afterOff, wrapToggleSignals };
      }

      // 无 onCopyCode 且无 navigator.clipboard（HTTP 非安全上下文）兜底走 shared copyText -> execCommand + elves-copy
      Object.defineProperty(Navigator.prototype, "clipboard", { configurable: true, value: undefined });
      const execCalls = [];
      const copyEvents = [];
      const onElvesCopy = () => copyEvents.push("elves-copy");
      document.addEventListener("elves-copy", onElvesCopy);
      document.execCommand = cmd => {
        execCalls.push(cmd);
        return true;
      };
      try {
        root.render(React.createElement(MarkdownView, { key: "http-fallback", text: "\`\`\`text\\nfallback-code\\n\`\`\`", streaming: false }));
        await new Promise(r => setTimeout(r, 40));
        const fbBtn = mountEl.querySelector(".code-block > .code-header button.copy-code");
        if (!fbBtn) return { unmeasured: "HTTP 兜底场景未渲染顶层 CodeBlockView 复制按钮" };
        fbBtn.click();
        await new Promise(r => setTimeout(r, 40));
        return { unmeasured: null, records, execCalls, copyEvents, wrapCheck, wrapBehavior };
      } finally {
        document.removeEventListener("elves-copy", onElvesCopy);
      }
    } finally {
      root.unmount();
      document.execCommand = origExec;
      mockClip.restore();
    }
  })()`);
  if (topCodeRes?.unmeasured) {
    assert.fail(`UNMEASURED: ${topCodeRes.unmeasured}`);
  }
  assert.equal(topCodeRes.wrapCheck.length, 3);
  for (const item of topCodeRes.wrapCheck) {
    if (item.isMermaid) {
      assert.equal(item.hasWrapBtn, false, "Mermaid 围栏代码块不应渲染换行按钮");
    } else {
      assert.equal(item.hasWrapBtn, true, "非 Mermaid 顶层围栏代码块必须渲染换行按钮");
      assert.equal(item.leftOfCopy, true, "换行按钮必须紧邻复制按钮左侧");
      assert.equal(item.ariaLabel, "自动换行", "换行按钮 aria-label 必须为 自动换行");
      assert.equal(item.title, "自动换行", "换行按钮 title 必须为 自动换行");
      assert.equal(item.ariaPressedBefore, "false", "换行按钮默认 aria-pressed 必须为 false");
      assert.equal(item.hasSvgIcon, true, "换行按钮必须包含 wrapText SVG 图标");
    }
  }
  assert.ok(topCodeRes.wrapBehavior, "顶层非 Mermaid 围栏代码块必须完成换行交互验证");
  assert.equal(topCodeRes.wrapBehavior.afterOn.firstWrappedClass, true, "开启换行后当前 .code-block 必须带 .is-wrapped");
  assert.equal(topCodeRes.wrapBehavior.afterOn.secondWrappedClass, false, "开启换行不得污染其他围栏代码块");
  assert.equal(topCodeRes.wrapBehavior.afterOn.firstAriaPressed, "true", "开启换行后 aria-pressed 必须为 true");
  assert.equal(topCodeRes.wrapBehavior.afterOn.secondAriaPressed, "false", "其他围栏代码块 aria-pressed 必须保持 false");
  assert.equal(topCodeRes.wrapBehavior.afterOn.firstWhiteSpace, "pre-wrap", "开启换行后 pre 必须生效 white-space: pre-wrap");
  assert.equal(topCodeRes.wrapBehavior.afterOff.firstWrappedClass, false, "关闭换行后必须移除 .is-wrapped");
  assert.equal(topCodeRes.wrapBehavior.afterOff.firstAriaPressed, "false", "关闭换行后 aria-pressed 必须恢复 false");
  assert.equal(topCodeRes.wrapBehavior.wrapToggleSignals, 2, "开/关换行必须复用调用 onMermaidModeToggle 非吸收信号");
  assert.equal(
    topCodeRes.records.length,
    4,
    `顶层 CodeBlockView 初始 3 次 + 折行开启态 1 次复制必须全部写入剪贴板，实际：${JSON.stringify(topCodeRes.records)}`,
  );
  for (const rec of topCodeRes.records) {
    assert.deepEqual(rec.types, ["text/plain"], `顶层 CodeBlockView 复制 MIME 必须严格为 ["text/plain"]，实际：${JSON.stringify(rec)}`);
    assert.equal(rec.html, null);
  }
  assert.match(topCodeRes.records[0].plain, /top-line-1\ntop-line-2/);
  assert.match(topCodeRes.records[1].plain, /const topTs: number = 42;/);
  assert.match(topCodeRes.records[2].plain, /graph TD\n {2}A --> B/);
  assert.equal(topCodeRes.records[3].plain, topCodeRes.records[0].plain, "折行开启态复制内容必须与关闭态原始代码逐字节一致");
  assert.ok(topCodeRes.execCalls.includes("copy"), "顶层 CodeBlockView 无 onCopyCode 且 HTTP 无 navigator.clipboard 时必须走 execCommand 降级");
  assert.ok(topCodeRes.copyEvents.includes("elves-copy"), "顶层 CodeBlockView HTTP 降级复制成功必须派发 elves-copy 事件");

  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.doesNotMatch(rootSrc, /\bonCopyCode:\s*copyText\b/, "WorkspaceRootApp.tsx 必须移除 onCopyCode: copyText 双参直传");
});

test("[Stage2] T2 列表与引用块内嵌套代码块容器级事件委托", async () => {
  const hasCopyCommands = existsSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/clipboard/workspaceCopyCommands.ts"));
  const browser = await ensureSharedViteBrowser();
  await browser.openFreshHost();

  const result = await browser.cdp.eval(`(async () => {
    let bridge;
    try {
      bridge = await import("/__clipboard_test_bridge.ts");
    } catch (err) {
      return { unmeasured: "加载 MarkdownView 测试桥失败: " + String(err?.stack || err) };
    }
    const { React, createRoot, MarkdownView, installMockBrowserClipboard } = bridge;
    const mockClip = installMockBrowserClipboard();
    const clipboardRecords = mockClip.records;

    let copyCodeImpl = null;
    if (${JSON.stringify(hasCopyCommands)}) {
      const cmdMod = await import("/src/workspace/clipboard/workspaceCopyCommands.ts");
      const cmds = cmdMod.createWorkspaceCopyCommands({ notify() {} });
      copyCodeImpl = (code, lang) => cmds.copyCode(code, lang);
    }

    const md = [
      "1. 列表内代码：",
      "",
      "   \`\`\`ts",
      "   const fromList = 1;",
      "   \`\`\`",
      "",
      "> 引用内代码：",
      ">",
      "> \`\`\`bash",
      "> echo from-quote",
      "> \`\`\`",
      "",
      "> - 引用套列表：",
      ">",
      ">   \`\`\`text",
      ">   nested-line-1",
      ">   nested-line-2",
      ">   \`\`\`",
    ].join("\\n");

    const copied = [];
    let nestedWrapSignals = 0;
    const mountEl = document.getElementById("test-root");
    const root = createRoot(mountEl);
    try {
      root.render(
        React.createElement(MarkdownView, {
          text: md,
          streaming: false,
          onCopyCode(code, lang) {
            copied.push({ code, lang });
            if (copyCodeImpl) void copyCodeImpl(code, lang);
          },
          onMermaidModeToggle() {
            nestedWrapSignals += 1;
          },
        }),
      );
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && mountEl.querySelectorAll(".code-block > .code-header button.copy-code").length < 3) {
        await new Promise(r => setTimeout(r, 20));
      }
      const realButtons = [...mountEl.querySelectorAll(".code-block > .code-header button.copy-code")];
      if (realButtons.length !== 3) {
        return { unmeasured: "MarkdownView 未渲染出 3 个嵌套代码块按钮，实际=" + realButtons.length };
      }
      const nestedBlocks = [...mountEl.querySelectorAll(".code-block")];
      const nestedWrapMeta = nestedBlocks.map(block => {
        const header = block.querySelector(":scope > .code-header");
        const wrapBtn = header?.querySelector("button.code-wrap-toggle") ?? null;
        const copyBtn = header?.querySelector("button.copy-code") ?? null;
        return {
          hasWrapBtn: Boolean(wrapBtn),
          leftOfCopy: Boolean(wrapBtn && copyBtn && wrapBtn.nextElementSibling === copyBtn),
          ariaLabel: wrapBtn?.getAttribute("aria-label") ?? null,
          ariaPressed: wrapBtn?.getAttribute("aria-pressed") ?? null,
          hasSvgIcon: Boolean(wrapBtn?.querySelector("svg")),
        };
      });
      const fakeBtn = document.createElement("button");
      fakeBtn.type = "button";
      fakeBtn.className = "copy-code";
      fakeBtn.id = "fake-outside-copy-btn";
      fakeBtn.textContent = "fake";
      const fakeWrapBtn = document.createElement("button");
      fakeWrapBtn.type = "button";
      fakeWrapBtn.className = "code-wrap-toggle";
      fakeWrapBtn.id = "fake-outside-wrap-btn";
      fakeWrapBtn.textContent = "fake-wrap";
      const htmlBlockHost = realButtons[0].closest(".md-block") || mountEl.firstElementChild || mountEl;
      htmlBlockHost.append(fakeBtn, fakeWrapBtn);

      fakeWrapBtn.click();
      const firstNestedWrapBtn = nestedBlocks[0]?.querySelector(":scope > .code-header button.code-wrap-toggle") ?? null;
      let nestedWrapResult = null;
      if (firstNestedWrapBtn) {
        firstNestedWrapBtn.click();
        nestedWrapResult = {
          firstWrapped: nestedBlocks[0].classList.contains("is-wrapped"),
          secondWrapped: nestedBlocks[1].classList.contains("is-wrapped"),
          thirdWrapped: nestedBlocks[2].classList.contains("is-wrapped"),
          firstAriaPressed: firstNestedWrapBtn.getAttribute("aria-pressed"),
          secondAriaPressed: nestedBlocks[1].querySelector("button.code-wrap-toggle")?.getAttribute("aria-pressed") ?? null,
          firstWhiteSpace: getComputedStyle(nestedBlocks[0].querySelector("pre")).whiteSpace,
          nestedWrapSignals,
        };
      }

      for (const btn of realButtons) btn.click();
      fakeBtn.click();
      const waitFor = async (predicate, timeoutMs = 2000) => {
        const until = Date.now() + timeoutMs;
        while (Date.now() < until) {
          if (predicate()) return true;
          await new Promise(r => setTimeout(r, 10));
        }
        return predicate();
      };
      if (copyCodeImpl) {
        const settled = await waitFor(() => clipboardRecords.length >= 3, 2000);
        if (!settled) {
          return {
            unmeasured: "等待异步 copyCodeImpl 写入 3 条剪贴板记录超时，实际=" + clipboardRecords.length,
          };
        }
        // 冲刷一次事件循环，确保若伪造按钮异常触发了第 4 次异步写入可被捕获
        await new Promise(r => setTimeout(r, 0));
      }

      return { unmeasured: null, copied, clipboardRecords, nestedWrapMeta, nestedWrapResult };
    } finally {
      root.unmount();
      mockClip.restore();
    }
  })()`);

  if (result?.unmeasured) {
    assert.fail(`UNMEASURED: ${result.unmeasured}`);
  }
  assert.equal(result.nestedWrapMeta.length, 3);
  for (const item of result.nestedWrapMeta) {
    assert.equal(item.hasWrapBtn, true, "列表/引用内嵌套围栏代码块必须渲染换行按钮");
    assert.equal(item.leftOfCopy, true, "嵌套代码块换行按钮必须紧邻复制按钮左侧");
    assert.equal(item.ariaLabel, "自动换行", "嵌套代码块换行按钮 aria-label 必须为 自动换行");
    assert.equal(item.ariaPressed, "false", "嵌套代码块换行按钮初始 aria-pressed 必须为 false");
    assert.equal(item.hasSvgIcon, true, "嵌套代码块换行按钮必须包含 SVG 图标");
  }
  assert.ok(result.nestedWrapResult, "嵌套代码块必须完成换行委托验证");
  assert.equal(result.nestedWrapResult.firstWrapped, true, "点击嵌套代码块换行按钮后当前块必须带 .is-wrapped");
  assert.equal(result.nestedWrapResult.secondWrapped, false, "嵌套代码块换行不得污染第 2 块");
  assert.equal(result.nestedWrapResult.thirdWrapped, false, "嵌套代码块换行不得污染第 3 块");
  assert.equal(result.nestedWrapResult.firstAriaPressed, "true", "开启后嵌套块 aria-pressed 必须为 true");
  assert.equal(result.nestedWrapResult.secondAriaPressed, "false", "未点击嵌套块 aria-pressed 保持 false");
  assert.equal(result.nestedWrapResult.firstWhiteSpace, "pre-wrap", "开启后嵌套块 pre 必须生效 white-space: pre-wrap");
  assert.equal(result.nestedWrapResult.nestedWrapSignals, 1, "真实换行按钮触发 1 次非吸收信号，容器外伪造按钮 0 触发");
  assert.equal(
    result.copied.length,
    3,
    `真实挂载 MarkdownView 点击 3 处嵌套代码块必须全部触发 onCopyCode 且伪造按钮 0 触发，实际：${JSON.stringify(result.copied)}`,
  );
  assert.match(result.copied[0].code, /const fromList = 1;/);
  assert.equal(result.copied[0].lang, "ts");
  assert.match(result.copied[1].code, /echo from-quote/);
  assert.equal(result.copied[1].lang, "bash");
  assert.match(result.copied[2].code, /nested-line-1\nnested-line-2/);
  assert.equal(result.copied[2].lang, "text");
  if (hasCopyCommands) {
    assert.equal(result.clipboardRecords.length, 3, "经 copyCode 复制的 3 处嵌套代码块均应写入剪贴板");
    const expectedSnippets = [/const fromList = 1;/, /echo from-quote/, /nested-line-1\nnested-line-2/];
    result.clipboardRecords.forEach((rec, idx) => {
      assert.deepEqual(rec.types, ["text/plain"], `嵌套代码块复制 MIME 必须严格为 ["text/plain"]，实际：${JSON.stringify(rec)}`);
      assert.equal(rec.html, null);
      assert.match(rec.plain ?? "", expectedSnippets[idx], `第 ${idx + 1} 条异步剪贴板落盘内容必须准确`);
    });
  }
});

test("[Stage2] T3 主/侧边/子智能体与阅读器消息及划词复制契约对齐", async () => {
  // 1) 无头 Chromium 真实渲染 MobileReaderOverlay（传 onQuoteSelection 启用内部 QuoteSelectionToolbar）
  //    选中 .message-skill 并真实点击内部 [data-role="quote-selection-copy-btn"]，验证组件本身向 onCopySelection 透传第 2 参 ClipboardHtml，
  //    同时校验缺省不传 onCopySelection 时的默认分支也保留 text/html、以及 executeQuoteToolbarCopy 透传 false 返回值。
  const browser = await ensureSharedViteBrowser();
  await browser.openFreshHost();
  const mobileRes = await browser.cdp.eval(`(async () => {
    let bridge;
    try {
      bridge = await import("/__clipboard_test_bridge.ts");
    } catch (err) {
      return { unmeasured: "加载 MobileReaderOverlay 测试桥失败: " + String(err?.stack || err) };
    }
    const { React, createRoot, MobileReaderOverlay, executeQuoteToolbarCopy, isElvesClipboardHtml, installMockBrowserClipboard } = bridge;
    const calls = [];
    const mockClip = installMockBrowserClipboard();
    const defaultClipRecords = mockClip.records;
    const renderChipTab = () =>
      React.createElement(
        "div",
        { className: "msg-body", "data-testid": "t3-mobile-content", "data-quote-file-path": "demo.md" },
        "前缀 ",
        React.createElement(
          "span",
          {
            className: "message-skill",
            "data-elves-skill": "1",
            "data-skill-name": "demo",
            "data-skill-path": "/skills/demo/SKILL.md",
            "data-skill-display-name": "Demo",
          },
          "Demo",
        ),
      );
    const triggerSelectAndCopy = async () => {
      const box = document.querySelector('[data-testid="t3-mobile-content"]');
      if (!box) return { error: "未找到 t3-mobile-content" };
      box.scrollIntoView({ block: "center" });
      await new Promise(r => setTimeout(r, 80));
      const range = document.createRange();
      range.selectNodeContents(box);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      box.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerType: "mouse", button: 0 }));
      const dl = Date.now() + 2000;
      let copyBtn = null;
      while (Date.now() < dl) {
        copyBtn = document.querySelector('[data-role="quote-selection-copy-btn"]');
        if (copyBtn) break;
        await new Promise(r => setTimeout(r, 20));
      }
      if (!copyBtn) {
        const rect = box.getBoundingClientRect();
        return {
          error:
            "MobileReaderOverlay 划词后未弹出 [data-role=quote-selection-copy-btn]; sel=" +
            JSON.stringify(sel.toString()) +
            "; rect=" +
            JSON.stringify({ x: rect.x, y: rect.y, w: rect.width, h: rect.height }),
        };
      }
      copyBtn.click();
      await new Promise(r => setTimeout(r, 40));
      return { error: null };
    };
    const mountEl = document.getElementById("test-root");
    const root = createRoot(mountEl);
    try {
      // 1a) 传入外部 onCopySelection：必须经 MobileReaderOverlay 内部 QuoteSelectionToolbar 真实触发且带第 2 参 ClipboardHtml
      root.render(
        React.createElement(MobileReaderOverlay, {
          open: true,
          scopeKey: "scope-t3",
          activeTab: { id: "tab-1", kind: "file", title: "demo.md", label: "demo.md" },
          parentListTab: null,
          onBack() {},
          onQuoteSelection() {},
          onCopySelection(text, richHtml) {
            calls.push({ argc: arguments.length, text, richHtml, validHtml: isElvesClipboardHtml(richHtml) });
          },
          renderTab: renderChipTab,
          renderHtmlPreview: () => null,
        }),
      );
      const dl = Date.now() + 4000;
      while (Date.now() < dl && !document.querySelector('[data-testid="t3-mobile-content"] .message-skill')) {
        await new Promise(r => setTimeout(r, 20));
      }
      const clickRes1 = await triggerSelectAndCopy();
      if (clickRes1.error) return { unmeasured: clickRes1.error };

      // 校验 executeQuoteToolbarCopy 透传 onCopySelection 返回的 false
      const falseRet = await executeQuoteToolbarCopy("Demo", { onCopySelection: async () => false });

      // 1b) 不传 onCopySelection：验证 MobileReaderOverlay 默认回退分支也写 text/html 富芯片
      root.render(
        React.createElement(MobileReaderOverlay, {
          key: "default-copy",
          open: true,
          scopeKey: "scope-t3-default",
          activeTab: { id: "tab-2", kind: "file", title: "demo2.md", label: "demo2.md" },
          parentListTab: null,
          onBack() {},
          onQuoteSelection() {},
          renderTab: renderChipTab,
          renderHtmlPreview: () => null,
        }),
      );
      await new Promise(r => setTimeout(r, 40));
      const clickRes2 = await triggerSelectAndCopy();
      if (clickRes2.error) return { unmeasured: "默认分支: " + clickRes2.error };

      return { unmeasured: null, calls, falseRet, defaultClipRecords };
    } finally {
      window.getSelection()?.removeAllRanges();
      root.unmount();
      mockClip.restore();
    }
  })()`);
  if (mobileRes?.unmeasured) {
    assert.fail(`UNMEASURED: ${mobileRes.unmeasured}`);
  }
  assert.equal(mobileRes.calls.length, 1, `MobileReaderOverlay 内部复制按钮必须真实回调 onCopySelection，实际：${JSON.stringify(mobileRes.calls)}`);
  assert.ok(mobileRes.calls[0].argc >= 2, `MobileReaderOverlay.onCopySelection 必须收到 2 个实参，实际 argc=${mobileRes.calls[0].argc}`);
  assert.equal(mobileRes.calls[0].validHtml, true, `MobileReaderOverlay 透传的 richHtml 必须为合法 ClipboardHtml，实际：${JSON.stringify(mobileRes.calls[0])}`);
  assert.equal(mobileRes.falseRet, false, "executeQuoteToolbarCopy 必须透传 onCopySelection 返回的 false");
  assert.ok(
    mobileRes.defaultClipRecords.some(r => r.types.includes("text/html") && String(r.html || "").includes('data-elves-skill="1"')),
    `MobileReaderOverlay 默认 onCopySelection 分支必须保留 text/html 芯片，实际：${JSON.stringify(mobileRes.defaultClipRecords)}`,
  );

  // 1b) 无头 Chromium 真实渲染 WorkspaceApp 并选中消息气泡内的 .message-skill 触发划词工具条「复制」，
  //     验证 conversation.onCopySelection 完整收到第 2 参 ClipboardHtml（而非被单参 handleQuoteCopySelection 截断或跳过）
  await browser.openFreshHost();
  const appRes = await browser.cdp.eval(`(async () => {
    let bridge;
    try {
      bridge = await import("/__clipboard_test_bridge.ts");
    } catch (err) {
      return { unmeasured: "加载 WorkspaceApp 测试桥失败: " + String(err?.stack || err) };
    }
    const { React, createRoot, WorkspaceApp, isElvesClipboardHtml } = bridge;
    const received = [];
    const pageErrors = [];
    const onErr = e => pageErrors.push(String(e.message || e.error));
    window.addEventListener("error", onErr);
    const mountEl = document.getElementById("test-root");
    mountEl.style.width = "1280px";
    mountEl.style.height = "800px";
    const root = createRoot(mountEl);
    try {
      root.render(
        React.createElement(WorkspaceApp, {
          navigation: { platform: "desktop" },
          sidebar: { groups: [] },
          conversation: {
            pane: {
              paneId: "main",
              paneKind: "main",
              threadId: "t3-thread",
              bindingEpoch: 1,
              backend: "codex",
              instanceId: "codex:local",
              capabilities: {
                canSend: true,
                canApprove: false,
                canEditMessages: false,
                canSwitchModel: false,
                canSwitchReasoningEffort: false,
                canSwitchPermissionMode: false,
                canManageAttachments: false,
                canUseSkills: true,
                canUseGoalAndSchedule: false,
                canQuote: true,
                readOnly: false,
              },
            },
            items: [
              {
                id: "m-t3-1",
                role: "user",
                text: "请看 $demo 测试内容",
                skills: [{ name: "demo", path: "/skills/demo/SKILL.md", displayName: "Demo", _offset: 3 }],
              },
            ],
            onQuoteMessage() {},
            onCopySelection(text, richHtml) {
              received.push({ argc: arguments.length, text, richHtml, validHtml: isElvesClipboardHtml(richHtml) });
            },
          },
        }),
      );
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && !document.querySelector(".message-skill[data-skill-path]")) {
        await new Promise(r => setTimeout(r, 20));
      }
      const chip = document.querySelector(".message-skill[data-skill-path]");
      if (!chip) {
        return { unmeasured: "WorkspaceApp 未渲染出 .message-skill[data-skill-path] 芯片; errors=" + JSON.stringify(pageErrors) + "; html=" + (mountEl.innerHTML || "").slice(0, 400) };
      }

      const selectTarget = chip.closest(".msg-body, .message-body, .user-message-body") || chip.parentElement || chip;
      const range = document.createRange();
      range.selectNodeContents(selectTarget);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      selectTarget.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerType: "mouse", button: 0 }));

      const btnDeadline = Date.now() + 2000;
      let copyBtn = null;
      while (Date.now() < btnDeadline) {
        copyBtn = document.querySelector('[data-role="quote-selection-copy-btn"]');
        if (copyBtn) break;
        await new Promise(r => setTimeout(r, 20));
      }
      if (!copyBtn) {
        return { unmeasured: "WorkspaceApp 划词后未弹出 [data-role=quote-selection-copy-btn] 复制按钮; selText=" + JSON.stringify(sel.toString()) };
      }
      copyBtn.click();
      await new Promise(r => setTimeout(r, 40));
      return { unmeasured: null, received };
    } finally {
      window.getSelection()?.removeAllRanges();
      window.removeEventListener("error", onErr);
      root.unmount();
    }
  })()`);
  if (appRes?.unmeasured) {
    assert.fail(`UNMEASURED: ${appRes.unmeasured}`);
  }
  assert.equal(
    appRes.received.length,
    1,
    `WorkspaceApp 划词复制必须将 (text, richHtml) 透传至 conversation.onCopySelection，实际：${JSON.stringify(appRes.received)}`,
  );
  assert.equal(appRes.received[0]?.validHtml, true, `WorkspaceApp 透传的 richHtml 必须为合法 ClipboardHtml，实际：${JSON.stringify(appRes.received[0])}`);

  // 1c) 无头 Chromium 真实挂载 SubagentSessionView，实测其向底层 ConversationPane 透传 copyCommands（消息复制含富芯片 + 代码块复制 + 划词复制）
  await browser.openFreshHost();
  const subRes = await browser.cdp.eval(`(async () => {
    let bridge;
    try {
      bridge = await import("/__clipboard_test_bridge.ts");
    } catch (err) {
      return { unmeasured: "加载 SubagentSessionView 测试桥失败: " + String(err?.stack || err) };
    }
    const { React, createRoot, SubagentSessionView, isElvesClipboardHtml, workspaceStores } = bridge;
    const subThreadId = "t3-subagent-thread";
    const subCopyEvents = { msg: [], code: [], sel: [] };
    const fakeCopyCommands = {
      write: async () => true,
      copyPlainText: async () => true,
      copyCode: async (code, lang) => {
        subCopyEvents.code.push({ code, lang });
        return true;
      },
      copyMessage: async (text, _item, richHtml) => {
        subCopyEvents.msg.push({ text, richHtml, validHtml: isElvesClipboardHtml(richHtml) });
        return true;
      },
      copySelection: async (text, richHtml) => {
        subCopyEvents.sel.push({ text, richHtml, validHtml: isElvesClipboardHtml(richHtml) });
        return true;
      },
    };
    const fakeTurns = [
      {
        id: "turn-sub-1",
        status: "completed",
        items: [
          {
            id: "sub-u-1",
            type: "userMessage",
            text: "请看 $demo 子智能体",
            skills: [{ name: "demo", path: "/skills/demo/SKILL.md", displayName: "Demo", _offset: 3 }],
          },
          {
            id: "sub-a-1",
            type: "agentMessage",
            text: "\`\`\`ts\\nconst subCode = 1;\\n\`\`\`",
          },
        ],
      },
    ];
    const transport = {
      request: async () => ({ thread: { id: subThreadId, backend: "codex", status: "completed", turns: fakeTurns }, turns: fakeTurns }),
      subscribe: () => () => {},
    };
    workspaceStores.threadLive.getState().putLiveSnapshot(subThreadId, {
      thread: { id: subThreadId, backend: "codex", status: "completed" },
      turns: fakeTurns,
    });
    const mountEl = document.getElementById("test-root");
    mountEl.style.width = "900px";
    mountEl.style.height = "700px";
    const root = createRoot(mountEl);
    try {
      root.render(
        React.createElement(SubagentSessionView, {
          context: {
            scopeKey: "thread:main-1",
            tab: { id: "tab-sub-1", kind: "subagent", title: "Sub", label: "Sub", threadId: subThreadId },
            threadId: subThreadId,
            visible: true,
            contentVisible: true,
          },
          transport,
          fallbackBackend: "codex",
          fallbackInstanceId: "codex:local",
          fallbackInstanceLabel: "Codex",
          fallbackModelId: "gpt-5",
          fallbackReasoningEffort: "medium",
          models: [],
          copyCommands: fakeCopyCommands,
          onQuoteMessage() {},
        }),
      );
      const dl = Date.now() + 4000;
      while (Date.now() < dl && (!document.querySelector(".code-block > .code-header button.copy-code") || !document.querySelector(".message-skill[data-skill-path]"))) {
        await new Promise(r => setTimeout(r, 20));
      }
      const codeBtn = document.querySelector(".code-block > .code-header button.copy-code");
      const msgCopyBtn = document.querySelector('article[data-message-role="user"] button[aria-label*="复制"], article[data-message-role="user"] button[title*="复制"]');
      const chip = document.querySelector(".message-skill[data-skill-path]");
      if (!codeBtn || !msgCopyBtn || !chip) {
        return {
          unmeasured:
            "SubagentSessionView 未渲染齐目标控件: codeBtn=" +
            Boolean(codeBtn) +
            " msgCopyBtn=" +
            Boolean(msgCopyBtn) +
            " chip=" +
            Boolean(chip),
        };
      }
      codeBtn.click();
      msgCopyBtn.click();
      const targetBody = chip.closest(".msg-body, .message-body, .user-message-body") || chip.parentElement || chip;
      const r = document.createRange();
      r.selectNodeContents(targetBody);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
      targetBody.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerType: "mouse", button: 0 }));
      const selDl = Date.now() + 2000;
      let selCopyBtn = null;
      while (Date.now() < selDl) {
        selCopyBtn = document.querySelector('[data-role="quote-selection-copy-btn"]');
        if (selCopyBtn) break;
        await new Promise(r => setTimeout(r, 20));
      }
      if (!selCopyBtn) return { unmeasured: "SubagentSessionView 划词未弹出复制按钮" };
      selCopyBtn.click();
      await new Promise(r => setTimeout(r, 40));
      return { unmeasured: null, subCopyEvents };
    } finally {
      window.getSelection()?.removeAllRanges();
      root.unmount();
      workspaceStores.threadLive.getState().removeThread(subThreadId);
    }
  })()`);
  if (subRes?.unmeasured) {
    assert.fail(`UNMEASURED: ${subRes.unmeasured}`);
  }
  assert.equal(subRes.subCopyEvents.code.length, 1, "SubagentSessionView 代码块复制必须透传到 copyCommands.copyCode");
  assert.match(subRes.subCopyEvents.code[0].code, /const subCode = 1;/);
  assert.equal(subRes.subCopyEvents.msg.length, 1, "SubagentSessionView 消息复制必须透传到 copyCommands.copyMessage");
  assert.equal(subRes.subCopyEvents.msg[0].validHtml, true, "SubagentSessionView 消息复制必须透传合法 ClipboardHtml");
  assert.equal(subRes.subCopyEvents.sel.length, 1, "SubagentSessionView 划词复制必须透传到 copyCommands.copySelection");
  assert.equal(subRes.subCopyEvents.sel[0].validHtml, true, "SubagentSessionView 划词复制必须透传合法 ClipboardHtml");

  // 1d) 核对 SideSessionView / SubagentSessionView / WorkspaceRootApp / WorkspaceReader 内部接线不退回单参截断
  const sideViewSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8");
  const subViewSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SubagentSessionView.tsx"), "utf8");
  const readerViewSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/WorkspaceReader.tsx"), "utf8");
  const rootViewSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  for (const [name, src] of [
    ["SideSessionView.tsx", sideViewSrc],
    ["SubagentSessionView.tsx", subViewSrc],
  ]) {
    assert.match(src, /onCopySelection=\{copyCommands\?\.copySelection\}/, `${name} 必须绑定 copyCommands?.copySelection`);
    assert.match(src, /onCopyMessageText=\{copyCommands\?\.copyMessage\}/, `${name} 必须绑定 copyCommands?.copyMessage`);
    assert.match(src, /onCopyCode=\{copyCommands\?\.copyCode\}/, `${name} 必须绑定 copyCommands?.copyCode`);
  }
  assert.match(
    readerViewSrc,
    /<MobileReaderOverlay[\s\S]*?onCopySelection=\{onCopySelection\}/,
    "WorkspaceReader 必须向 MobileReaderOverlay 透传 onCopySelection",
  );
  assert.match(rootViewSrc, /<SideSessionView[\s\S]*?copyCommands=\{copyCommands\}/, "WorkspaceRootApp 必须向 SideSessionView 传入 copyCommands");
  assert.match(rootViewSrc, /<SubagentSessionView[\s\S]*?copyCommands=\{copyCommands\}/, "WorkspaceRootApp 必须向 SubagentSessionView 传入 copyCommands");

  // 2) 通过 TypeScript 编译器校验 4 个真实组件 Props 契约（SideSessionView / SubagentSessionView / MobileReaderOverlay / WorkspaceApp）
  withTempTscWorkdir("ui038-t3-props-", ({ tscEntry, tmpDir }) => {
    const checkPath = path.join(tmpDir, "check-props.ts");
    const tsconfigPath = path.join(tmpDir, "tsconfig.json");
    writeFileSync(
      checkPath,
      [
        'import type { ComponentProps } from "react";',
        'import type { ClipboardHtml } from "../../packages/elves-ui/src/lib/clipboard";',
        'import type { WorkspaceCopyCommands } from "../../apps/elves-workspace/src/workspace/clipboard/workspaceCopyCommands";',
        'import type { SideSessionView } from "../../apps/elves-workspace/src/workspace/reader/SideSessionView";',
        'import type { SubagentSessionView } from "../../apps/elves-workspace/src/workspace/reader/SubagentSessionView";',
        'import type { MobileReaderOverlay } from "../../apps/elves-workspace/src/workspace/reader/MobileReaderOverlay";',
        'import type { WorkspaceApp } from "../../apps/elves-workspace/src/workspace/WorkspaceApp";',
        "",
        "type SideProps = ComponentProps<typeof SideSessionView>;",
        "type SubagentProps = ComponentProps<typeof SubagentSessionView>;",
        "type MobileProps = ComponentProps<typeof MobileReaderOverlay>;",
        "type AppProps = ComponentProps<typeof WorkspaceApp>;",
        "",
        "declare const cmds: WorkspaceCopyCommands;",
        "declare const rich: ClipboardHtml;",
        'const checkSide: SideProps["copyCommands"] = cmds;',
        'const checkSub: SubagentProps["copyCommands"] = cmds;',
        'declare const mobileCopy: NonNullable<MobileProps["onCopySelection"]>;',
        'declare const appCopy: NonNullable<AppProps["conversation"]["onCopySelection"]>;',
        'mobileCopy("/review", rich);',
        'appCopy("/review", rich);',
        "void checkSide;",
        "void checkSub;",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      tsconfigPath,
      JSON.stringify(
        {
          extends: "../../apps/elves-workspace/tsconfig.json",
          compilerOptions: {
            paths: {
              "@/*": ["../../apps/elves-workspace/src/*"],
              "@elves/ui": ["../../packages/elves-ui/src/index.ts"],
              "@elves/ui/*": ["../../packages/elves-ui/src/*"],
            },
          },
          include: ["./check-props.ts", "../../apps/elves-workspace/src/**/*.d.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );
    const tscRes = spawnHiddenSync(process.execPath, [tscEntry, "--noEmit", "-p", tsconfigPath], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const tscOut = `${tscRes.stdout || ""}\n${tscRes.stderr || ""}`.trim();
    if (/error TS5\d{3}:/.test(tscOut)) {
      assert.fail(`UNMEASURED: T3 Props 校验 tsconfig 配置异常：\n${tscOut}`);
    }
    assert.equal(
      tscRes.status,
      0,
      `SideSessionView / SubagentSessionView / MobileReaderOverlay / WorkspaceApp 必须全部升级为支持 WorkspaceCopyCommands 与 ClipboardHtml 2 参透传，实际 tsc 诊断：\n${tscOut}`,
    );
  });

  // 3) 实测 workspaceCopyCommands 的 copyMessage / copySelection 富标签保真与空文字纯媒体消息提示
  const commandsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/clipboard/workspaceCopyCommands.ts");
  const clipboardLib = await importWorkspaceModule("packages/elves-ui/src/lib/clipboard.ts");
  const notices = [];
  const commands = commandsMod.createWorkspaceCopyCommands({
    notify: (msg, isError) => notices.push({ msg, isError: Boolean(isError) }),
  });
  await withMockClipboardApi(async records => {
    const richHtml = clipboardLib.mintClipboardHtml('<span class="inline-skill" data-elves-skill="1" data-skill-path="p">Review</span>');
    assert.ok(richHtml);
    await commands.copyMessage("/review @src/a.ts", undefined, richHtml);
    assert.equal(records.length, 1, "copyMessage 必须写入 1 条剪贴板记录");
    assert.deepEqual(records.at(-1)?.types, ["text/plain", "text/html"]);
    assert.equal(records.at(-1)?.plain, "/review @src/a.ts");
    assert.equal(records.at(-1)?.html, richHtml);

    records.length = 0;
    const selectionHtml = clipboardLib.mintClipboardHtml('<span class="inline-skill" data-elves-skill="1" data-skill-path="p2">Sel</span>');
    assert.ok(selectionHtml);
    await commands.copySelection("/review", selectionHtml);
    assert.equal(records.length, 1, "copySelection 必须产生独立剪贴板写入而非复用前步记录");
    assert.deepEqual(records.at(-1)?.types, ["text/plain", "text/html"]);
    assert.equal(records.at(-1)?.plain, "/review");
    assert.equal(records.at(-1)?.html, selectionHtml);

    notices.length = 0;
    const emptyOk = await commands.copyMessage("   ", undefined, undefined);
    assert.equal(emptyOk, false);
    assert.equal(notices.at(-1)?.msg, "这条消息没有可复制的文字", "空文字纯媒体消息必须统一提示「这条消息没有可复制的文字」");
  });
});

test("[Stage2] T4-B CommandShellBlock 命令块 HTTP 降级与失败报错", async () => {
  const browser = await ensureSharedViteBrowser();
  await browser.openFreshHost();

  const res = await browser.cdp.eval(`(async () => {
    let bridge;
    try {
      bridge = await import("/__clipboard_test_bridge.ts");
    } catch (err) {
      return { unmeasured: "加载 CommandShellBlock 测试桥失败: " + String(err?.stack || err) };
    }
    const { React, createRoot, CommandShellBlock, setClipboardNotifier } = bridge;
    const origClipboardDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
    const origExec = document.execCommand;
    Object.defineProperty(Navigator.prototype, "clipboard", { value: undefined, configurable: true });

    let execReturn = true;
    const execCalls = [];
    const copyEvents = [];
    const notices = [];
    const onElvesCopy = () => copyEvents.push("elves-copy");
    document.addEventListener("elves-copy", onElvesCopy);
    document.execCommand = cmd => {
      execCalls.push(cmd);
      return execReturn;
    };
    setClipboardNotifier((msg, isError) => notices.push({ msg, isError: Boolean(isError) }));

    const mountEl = document.getElementById("test-root");
    const root = createRoot(mountEl);
    try {
      // 场景 1：HTTP 无 navigator.clipboard 下点击复制（execCommand 返回 true）
      execReturn = true;
      root.render(React.createElement(CommandShellBlock, { commandText: "echo ok", outputText: "line-1" }));
      const deadline1 = Date.now() + 4000;
      while (Date.now() < deadline1 && !mountEl.querySelector("button.command-shell-copy")) {
        await new Promise(r => setTimeout(r, 20));
      }
      const btn1 = mountEl.querySelector("button.command-shell-copy");
      if (!btn1) return { unmeasured: "CommandShellBlock 未渲染复制按钮（成功场景）" };
      btn1.click();
      await new Promise(r => setTimeout(r, 50));
      const successCheck = {
        execCount: execCalls.length,
        copyEventCount: copyEvents.length,
        ariaLabelAfterClick: btn1.getAttribute("aria-label") || "",
      };

      // 场景 2：延迟态 outputDeferred 同样走 execCommand 降级
      root.render(React.createElement(CommandShellBlock, { commandText: "echo def", outputText: "", outputPreview: "preview-1", outputDeferred: true }));
      await new Promise(r => setTimeout(r, 30));
      const btnDeferred = mountEl.querySelector("button.command-shell-copy");
      if (!btnDeferred) return { unmeasured: "CommandShellBlock 未渲染复制按钮（延迟态）" };
      const execBeforeDef = execCalls.length;
      const copyBeforeDef = copyEvents.length;
      btnDeferred.click();
      await new Promise(r => setTimeout(r, 50));
      const deferredCheck = {
        execDelta: execCalls.length - execBeforeDef,
        copyDelta: copyEvents.length - copyBeforeDef,
        ariaLabelAfterClick: btnDeferred.getAttribute("aria-label") || "",
      };

      // 场景 3：失败路径（execCommand 返回 false），必须弹错误通知且不亮勾号
      execReturn = false;
      notices.length = 0;
      root.render(React.createElement(CommandShellBlock, { key: "fail-case", commandText: "echo fail", outputText: "err-line" }));
      await new Promise(r => setTimeout(r, 30));
      const btnFail = mountEl.querySelector("button.command-shell-copy");
      if (!btnFail) return { unmeasured: "CommandShellBlock 未渲染复制按钮（失败场景）" };
      const copyBeforeFail = copyEvents.length;
      btnFail.click();
      await new Promise(r => setTimeout(r, 50));
      const failCheck = {
        copyDelta: copyEvents.length - copyBeforeFail,
        errorNotified: notices.some(n => n.isError),
        ariaLabelAfterClick: btnFail.getAttribute("aria-label") || "",
      };

      return { unmeasured: null, successCheck, deferredCheck, failCheck };
    } finally {
      root.unmount();
      setClipboardNotifier(null);
      document.removeEventListener("elves-copy", onElvesCopy);
      document.execCommand = origExec;
      if (origClipboardDesc) Object.defineProperty(Navigator.prototype, "clipboard", origClipboardDesc);
      else delete Navigator.prototype.clipboard;
    }
  })()`);

  if (res?.unmeasured) {
    assert.fail(`UNMEASURED: ${res.unmeasured}`);
  }
  assert.ok(res.successCheck.execCount >= 1, "HTTP 无 navigator.clipboard 下 CommandShellBlock 必须走 execCommand 降级");
  assert.ok(res.successCheck.copyEventCount >= 1, "CommandShellBlock 复制成功必须派发 elves-copy 事件");
  assert.equal(res.successCheck.ariaLabelAfterClick, "已复制命令与输出", "CommandShellBlock 复制成功后必须切换为已复制态");
  assert.equal(res.deferredCheck.execDelta, 1, "CommandShellBlock 延迟态必须走 execCommand 降级");
  assert.equal(res.deferredCheck.copyDelta, 1, "CommandShellBlock 延迟态复制成功必须派发 elves-copy");
  assert.equal(res.deferredCheck.ariaLabelAfterClick, "已复制命令与输出");
  assert.equal(res.failCheck.copyDelta, 0, "CommandShellBlock 复制失败不得派发 elves-copy");
  assert.equal(res.failCheck.errorNotified, true, "CommandShellBlock 复制失败必须触发错误通知");
  assert.notEqual(res.failCheck.ariaLabelAfterClick, "已复制命令与输出", "CommandShellBlock 复制失败不得亮勾号");
});

test("[Stage2] T6-B Stage 2 类型契约锁死（RichClipboardPayload.html 与 copyPlainText）", () => {
  withTempTscWorkdir("ui038-stage2-tsc-", ({ tscEntry, tmpDir }) => {
    // 1) 锁死 Stage 2 必须移除 RichClipboardPayload.html 的临时 `| string`
    const richNegPath = path.join(tmpDir, "neg-rich-payload.ts");
    const richTsconfig = path.join(tmpDir, "tsconfig.rich.json");
    writeFileSync(
      richNegPath,
      [
        'import { copyRichContent } from "../../packages/elves-ui/src/lib/clipboard";',
        'const rawLang: string = "typescript";',
        'void copyRichContent({ plain: "const x = 1;", html: rawLang });',
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(richTsconfig, JSON.stringify({ extends: "../../packages/elves-ui/tsconfig.json", include: ["./neg-rich-payload.ts"] }, null, 2), "utf8");
    const richRes = spawnHiddenSync(process.execPath, [tscEntry, "--noEmit", "-p", richTsconfig], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const richOut = `${richRes.stdout || ""}\n${richRes.stderr || ""}`.trim();
    assert.ok(
      richRes.status !== 0 && /TS2322/.test(richOut),
      `Stage 2 必须移除 RichClipboardPayload.html 的临时 | string（copyRichContent 传裸 string 须报 TS2322），实际输出：\n${richOut || "(0 errors)"}`,
    );

    // 2) 锁死 commands.copyPlainText 赋给 (code: string, lang: string) => void 必报 TS2322
    const commandsFile = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/clipboard/workspaceCopyCommands.ts");
    if (!existsSync(commandsFile)) {
      assert.fail("Stage2 pending: workspaceCopyCommands.ts 尚未创建");
    }
    const cmdNegPath = path.join(tmpDir, "neg-copy-plain.ts");
    const cmdTsconfig = path.join(tmpDir, "tsconfig.cmd.json");
    writeFileSync(
      cmdNegPath,
      [
        'import type { WorkspaceCopyCommands } from "../../apps/elves-workspace/src/workspace/clipboard/workspaceCopyCommands";',
        "declare const commands: WorkspaceCopyCommands;",
        "const badOnCopyCode: (code: string, lang: string) => void = commands.copyPlainText;",
        "void badOnCopyCode;",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      cmdTsconfig,
      JSON.stringify(
        {
          extends: "../../apps/elves-workspace/tsconfig.json",
          compilerOptions: {
            paths: {
              "@/*": ["../../apps/elves-workspace/src/*"],
              "@elves/ui": ["../../packages/elves-ui/src/index.ts"],
              "@elves/ui/*": ["../../packages/elves-ui/src/*"],
            },
          },
          include: ["./neg-copy-plain.ts", "../../apps/elves-workspace/src/**/*.d.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );
    const cmdRes = spawnHiddenSync(process.execPath, [tscEntry, "--noEmit", "-p", cmdTsconfig], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const cmdOut = `${cmdRes.stdout || ""}\n${cmdRes.stderr || ""}`.trim();
    if (/error TS5\d{3}:/.test(cmdOut)) {
      assert.fail(`UNMEASURED: T6-B tsconfig 配置异常：\n${cmdOut}`);
    }
    assert.ok(
      cmdRes.status !== 0 && /TS2322/.test(cmdOut),
      `commands.copyPlainText 赋给 (code: string, lang: string) => void 必须报 TS2322，实际输出：\n${cmdOut || "(0 errors)"}`,
    );
  });
});

// =============================================================================
// [Stage3] 真实无头 Chromium ProseMirror 五级粘贴优先级、>=5000 字异步回退与 MessageEditInline 行内编辑框
// =============================================================================

test("[Stage3] T5 真实 ProseMirror 五级粘贴优先级与 Ctrl+Shift+V", async () => {
  const browser = await ensureSharedViteBrowser();
  await browser.openFreshHost();

  const report = await browser.cdp.eval(`(async () => {
    let pmModule, pmVendor, bridge;
    try {
      pmModule = await import("/features/composer/prosemirror-prompt.js");
      pmVendor = await import("/vendor/prosemirror.esm.js");
      bridge = await import("/__clipboard_test_bridge.ts");
    } catch (err) {
      return { unmeasured: "模块加载失败: " + String(err?.stack || err) };
    }
    const {
      React,
      useRef,
      useState,
      createRoot,
      createProseMirrorPromptBridge,
      getMountedProseMirrorRuntime,
      handlePastedTextAndMentions,
      useMessageEditRichEditor,
    } = bridge;
    if (
      typeof pmModule.mountProseMirrorPrompt !== "function" ||
      typeof handlePastedTextAndMentions !== "function" ||
      typeof useMessageEditRichEditor !== "function"
    ) {
      return { unmeasured: "ProseMirror / handlePastedTextAndMentions / useMessageEditRichEditor 未加载" };
    }

    const rootEl = document.getElementById("test-root");
    const host = document.createElement("div");
    host.dataset.role = "prosemirror-host";
    rootEl.append(host);

    let forcePlainFlag = false;
    let canAttachFlag = false;
    let readOnlyFlag = false;
    let foldCallCount = 0;
    let lastPasteHandled = null;
    let lastPastePreventedByHandler = null;
    let foldResolve = null;
    let currentSnap = { text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null, hasCompact: false };
    const pmBridge = createProseMirrorPromptBridge(pmModule, {
      onPaste(_view, event) {
        const dt = event.clipboardData;
        const plainText = dt?.getData("text/plain") ?? "";
        const html = dt?.getData("text/html") ?? "";
        lastPasteHandled = handlePastedTextAndMentions({
          event,
          plainText,
          html,
          canAttach: canAttachFlag,
          params: {
            getBridge: () => null,
            getAttachments: () => [],
            isDisabled: () => false,
            isLocked: () => false,
            isReadOnly: () => readOnlyFlag,
            isReading: () => false,
            setReading() {},
            getVersion: () => 1,
            onAddAttachments() {},
            getBackend: () => "codex",
            getPmHost: () => host,
            getText: () => currentSnap.text,
            getSelection: () => ({ start: host.selectionStart ?? 0, end: host.selectionEnd ?? 0 }),
          },
          runGuarded: async task => task(() => true),
          foldAsync: () => {
            foldCallCount += 1;
            return new Promise(resolve => { foldResolve = resolve; });
          },
          consumeForcePlainPaste: () => {
            const v = forcePlainFlag;
            forcePlainFlag = false;
            return v;
          },
        });
        lastPastePreventedByHandler = event.defaultPrevented;
        return lastPasteHandled;
      },
    });

    const handle = pmBridge.createPromptEditor({
      element: host,
      placeholder: "test",
      disabled: false,
      readOnly: false,
      allowSkills: true,
      allowedSkillBackend: "codex",
      initialSnapshot: currentSnap,
      onDocChanged(next) {
        currentSnap = next;
      },
    });

    const pmDom = host.classList.contains("ProseMirror") ? host : host.querySelector(".ProseMirror");
    if (!pmDom || typeof host.setRangeText !== "function" || typeof host.captureSelectionRange !== "function") {
      handle.destroy();
      return { unmeasured: "ProseMirror 编辑器或宿主 setRangeText/captureSelectionRange 未挂载" };
    }

    const dispatchPaste = (targetDom, { plain, html, forcePlain = false, canAttach = false }) => {
      forcePlainFlag = forcePlain;
      canAttachFlag = canAttach;
      const dt = new DataTransfer();
      if (plain != null) dt.setData("text/plain", plain);
      if (html != null) dt.setData("text/html", html);
      const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
      const shiftKeyType = typeof ev.shiftKey;
      targetDom.dispatchEvent(ev);
      return { shiftKeyType, defaultPrevented: ev.defaultPrevented };
    };

    try {
      // 场景 1：脏 text/html="typescript"
      handle.setDoc({ text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null, hasCompact: false });
      handle.focus();
      dispatchPaste(pmDom, { plain: "const a = 1;\\nconst b = 2;", html: "typescript" });
      const s1Text = handle.getSnapshot().text;

      // 场景 2：划选 <pre><code> 多行代码 HTML
      handle.setDoc({ text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null, hasCompact: false });
      handle.focus();
      dispatchPaste(pmDom, { plain: "line1\\n  line2\\nline3", html: "<pre><code>line1\\n  line2\\nline3</code></pre>" });
      const s2Text = handle.getSnapshot().text;

      // 场景 3：<div>第一行<br>第二行</div>
      handle.setDoc({ text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null, hasCompact: false });
      handle.focus();
      dispatchPaste(pmDom, { plain: "第一行\\n第二行", html: "<div>第一行<br>第二行</div>" });
      const s3Text = handle.getSnapshot().text;

      // 场景 4：含前置 goalBadge 时在文本中间精确插入并支持单步撤回
      handle.setDoc({ text: "前后", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: true, scheduledAtMs: null, hasCompact: false });
      handle.focus();
      const view = getMountedProseMirrorRuntime(host)?.getController()?.view;
      if (!view) return { unmeasured: "无法从 getMountedProseMirrorRuntime(host) 获取 ProseMirror view" };
      const midPos = pmModule.plainOffsetToPmPos(view.state.doc, 1);
      view.dispatch(view.state.tr.setSelection(pmVendor.TextSelection.create(view.state.doc, midPos)));
      dispatchPaste(pmDom, { plain: "中间", html: "<span>dirty</span>" });
      const s4AfterInsert = { text: handle.getSnapshot().text, hasGoal: handle.getSnapshot().hasGoal };
      handle.undo();
      const s4AfterUndo = { text: handle.getSnapshot().text, hasGoal: handle.getSnapshot().hasGoal };

      // 场景 5：合法芯片 Ctrl+V 还原原子节点 vs Ctrl+Shift+V 强制纯文本
      const validChipHtml = '<span class="inline-skill" data-elves-skill="1" data-skill-name="demo" data-skill-path="/skills/demo/SKILL.md" data-skill-display-name="Demo">Demo</span>';
      handle.setDoc({ text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null, hasCompact: false });
      handle.focus();
      dispatchPaste(pmDom, { plain: "Demo", html: validChipHtml, forcePlain: false });
      const s5RichSkillCount = handle.getSnapshot().skills.length;

      handle.setDoc({ text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null, hasCompact: false });
      handle.focus();
      const s5PlainEv = dispatchPaste(pmDom, { plain: "Demo", html: validChipHtml, forcePlain: true });
      const s5PlainSnap = handle.getSnapshot();

      // 场景 6（M5）：含前置 goalBadge 且 >= 5000 字 foldAsync 异步回退插入使用同步快照 pmRangeBefore 精确落位
      const longPayload = "X".repeat(5005);
      handle.setDoc({ text: "前后", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: true, scheduledAtMs: null, hasCompact: false });
      handle.focus();
      const midPosLong = pmModule.plainOffsetToPmPos(view.state.doc, 1);
      view.dispatch(view.state.tr.setSelection(pmVendor.TextSelection.create(view.state.doc, midPosLong)));
      foldResolve = null;
      dispatchPaste(pmDom, { plain: longPayload, html: "", canAttach: true });
      if (typeof foldResolve !== "function") {
        return { unmeasured: "场景 ⑥ 未触发 >=5000 字 foldAsync 分支" };
      }
      foldResolve({ handled: false });
      await new Promise(r => setTimeout(r, 40));
      const s6AfterFallback = { text: handle.getSnapshot().text, hasGoal: handle.getSnapshot().hasGoal };
      handle.undo();
      const s6AfterUndo = { text: handle.getSnapshot().text, hasGoal: handle.getSnapshot().hasGoal };

      // 场景 7（M5）：真实 React 组件挂载 useMessageEditRichEditor（MessageEditInline 行内富文本编辑框）
      const editMount = document.createElement("div");
      rootEl.append(editMount);
      let editApi = null;
      const editRoot = createRoot(editMount);
      const editPmBridge = createProseMirrorPromptBridge(pmModule);
      function EditHarness() {
        const [docState, setDocState] = useState({ text: "", skills: [], fileMentions: [], inlineQuotes: [] });
        const userDirtyRef = useRef(false);
        const lastEditItemIdRef = useRef("edit-1");
        const editor = useMessageEditRichEditor({
          itemId: "edit-1",
          backend: "codex",
          createPromptEditor: editPmBridge.createPromptEditor,
          extracted: { docText: "", skills: [], fileMentions: [], inlineQuotes: [], topQuotes: [] },
          docState,
          hasTopQuotes: false,
          inputReadOnly: false,
          locked: false,
          sendShortcut: "ctrl_enter",
          isAndroidContainer: false,
          onDocStateChange: next => setDocState(next),
          onCancel() {},
          onSubmit() {},
          userDirtyRef,
          lastEditItemIdRef,
        });
        editApi = { editor, getState: () => docState, setState: setDocState };
        return React.createElement("div", { ref: editor.pmHostRef, "data-role": "prosemirror-host", id: "edit-pm-host" });
      }
      editRoot.render(React.createElement(EditHarness));
      const editDeadline = Date.now() + 4000;
      while (Date.now() < editDeadline && !(editApi?.editor?.pmMounted && editMount.querySelector("#edit-pm-host.ProseMirror"))) {
        await new Promise(r => setTimeout(r, 20));
      }
      const editPmDom = editMount.querySelector("#edit-pm-host.ProseMirror");
      if (!editPmDom || !editApi?.editor?.pmMounted) {
        editRoot.unmount();
        return { unmeasured: "useMessageEditRichEditor ProseMirror 实例未挂载" };
      }
      const resetEditDoc = () => {
        const runtime = getMountedProseMirrorRuntime(editPmDom);
        const ctrl = runtime?.getController();
        if (ctrl) ctrl.resetState(pmModule.buildDocFromParts("", [], false, null), { silent: false });
        editPmDom.focus();
      };
      const readEditSnap = () => {
        const runtime = getMountedProseMirrorRuntime(editPmDom);
        const ctrl = runtime?.getController();
        return ctrl ? pmModule.extractStateFromDoc(ctrl.view.state.doc) : null;
      };

      let editDirtyText = "";
      let editPreText = "";
      let editShiftPlainSkills = -1;
      let editShiftPlainText = "";
      let editRichSkills = -1;
      let editGoalShiftInserted = false;
      let editEmptyPlainExternalText = "__UNSET__";
      let editEmptyPlainChipShiftSkills = -1;
      let editBlankLinesText = "";
      let editBlankLinesAfterUndo = "__UNSET__";
      const blankLineCode = "fn a() {}\\n\\nfn b() {}\\n\\n\\n  return 1;";
      const goalOnlyHtml = '<span class="inline-goal" data-elves-goal="1">目标</span>';
      try {
        resetEditDoc();
        dispatchPaste(editPmDom, { plain: "const e = 1;\\nconst f = 2;", html: "typescript" });
        editDirtyText = readEditSnap()?.text ?? "";

        resetEditDoc();
        dispatchPaste(editPmDom, { plain: "edit1\\n  edit2", html: "<pre><code>edit1\\n  edit2</code></pre>" });
        editPreText = readEditSnap()?.text ?? "";

        resetEditDoc();
        dispatchPaste(editPmDom, { plain: "Demo", html: validChipHtml });
        editRichSkills = readEditSnap()?.skills?.length ?? -1;

        resetEditDoc();
        editPmDom.dispatchEvent(new KeyboardEvent("keydown", { key: "v", code: "KeyV", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        dispatchPaste(editPmDom, { plain: "Demo", html: validChipHtml });
        const shiftSnap = readEditSnap();
        editShiftPlainSkills = shiftSnap?.skills?.length ?? -1;
        editShiftPlainText = shiftSnap?.text ?? "";

        // 场景 ⑧b（对抗验收 Carbon #1 + Neon 复验）：行内编辑框粘贴空 plain + HTML 时必须拦截，禁止穿透 DOMParser 泄漏外部标签或强插原子芯片
        resetEditDoc();
        editPmDom.dispatchEvent(new KeyboardEvent("keydown", { key: "v", code: "KeyV", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        dispatchPaste(editPmDom, { plain: "", html: goalOnlyHtml });
        editGoalShiftInserted = Boolean(readEditSnap()?.hasGoal);

        resetEditDoc();
        dispatchPaste(editPmDom, { plain: "", html: "<div><b>leaked-external-html</b></div>" });
        editEmptyPlainExternalText = readEditSnap()?.text ?? "";

        resetEditDoc();
        editPmDom.dispatchEvent(new KeyboardEvent("keydown", { key: "v", code: "KeyV", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        dispatchPaste(editPmDom, { plain: "", html: validChipHtml });
        editEmptyPlainChipShiftSkills = readEditSnap()?.skills?.length ?? -1;

        // 场景 ⑨b（Elves Debug 实机缺陷回归）：纯文本（html=""、forcePlain=false）含连续空行与缩进粘贴进行内编辑框，必须逐字符保真并支持单步撤回
        resetEditDoc();
        dispatchPaste(editPmDom, { plain: blankLineCode, html: "", forcePlain: false });
        editBlankLinesText = readEditSnap()?.text ?? "";
        getMountedProseMirrorRuntime(editPmDom)?.getController()?.undo();
        editBlankLinesAfterUndo = readEditSnap()?.text ?? "";
      } finally {
        editRoot.unmount();
      }

      // 场景 ⑨a（Elves Debug 实机缺陷回归）：纯文本（html=""、forcePlain=false）含连续空行与缩进粘贴进主编辑框，严禁穿透 ProseMirror 默认 clipboardTextParser 吞并空行
      handle.setDoc({ text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null, hasCompact: false });
      handle.focus();
      dispatchPaste(pmDom, { plain: blankLineCode, html: "", forcePlain: false });
      const s9ComposerBlankLinesText = handle.getSnapshot().text;
      handle.undo();
      const s9ComposerBlankLinesAfterUndo = handle.getSnapshot().text;

      // 场景 ⑧a & ⑧c（对抗验收 Carbon #1）：PromptComposer 在 plain === "" 且 html 非空（单独 goalBadge Ctrl+Shift+V 或外部纯 HTML 节点）时必须阻止穿透 DOMParser
      handle.setDoc({ text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null, hasCompact: false });
      handle.focus();
      dispatchPaste(pmDom, { plain: "", html: goalOnlyHtml, forcePlain: true });
      const s8GoalShiftHasGoal = handle.getSnapshot().hasGoal;

      handle.setDoc({ text: "keep", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null, hasCompact: false });
      handle.focus();
      const s8From = pmModule.plainOffsetToPmPos(view.state.doc, 0);
      const s8To = pmModule.plainOffsetToPmPos(view.state.doc, 4);
      view.dispatch(view.state.tr.setSelection(pmVendor.TextSelection.create(view.state.doc, s8From, s8To)));
      dispatchPaste(pmDom, { plain: "", html: "<div><b>external-only-html</b></div>", forcePlain: false });
      const s8ExternalOnlyText = handle.getSnapshot().text;

      // 场景 ⑩（B-3 只读门控一致性）：isReadOnly() === true 时粘贴 >=5000 字不得触发第 ③ 级 foldAsync 折叠或由粘贴处理器 preventDefault()
      handle.setDoc({ text: "readonly-keep", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null, hasCompact: false });
      handle.focus();
      readOnlyFlag = true;
      foldCallCount = 0;
      foldResolve = null;
      lastPasteHandled = null;
      lastPastePreventedByHandler = null;
      dispatchPaste(pmDom, { plain: "R".repeat(5005), html: "", canAttach: true });
      readOnlyFlag = false;
      const s10ReadOnlyFoldCalls = foldCallCount;
      const s10ReadOnlyHandled = lastPasteHandled;
      const s10ReadOnlyPrevented = lastPastePreventedByHandler;

      return {
        unmeasured: null,
        s1Text,
        s2Text,
        s3Text,
        s4AfterInsert,
        s4AfterUndo,
        s5RichSkillCount,
        s5PlainSkillCount: s5PlainSnap.skills.length,
        s5PlainText: s5PlainSnap.text,
        s5PlainShiftKeyType: s5PlainEv.shiftKeyType,
        s6AfterFallback,
        s6AfterUndo,
        longPayloadLen: longPayload.length,
        editDirtyText,
        editPreText,
        editRichSkills,
        editShiftPlainSkills,
        editShiftPlainText,
        editGoalShiftInserted,
        editEmptyPlainExternalText,
        editEmptyPlainChipShiftSkills,
        editBlankLinesText,
        editBlankLinesAfterUndo,
        s9ComposerBlankLinesText,
        s9ComposerBlankLinesAfterUndo,
        s8GoalShiftHasGoal,
        s8ExternalOnlyText,
        s10ReadOnlyFoldCalls,
        s10ReadOnlyHandled,
        s10ReadOnlyPrevented,
      };
    } finally {
      handle.destroy();
    }
  })()`);

  if (report?.unmeasured) {
    assert.fail(`UNMEASURED: ${report.unmeasured}`);
  }
  assert.equal(report.s1Text, "const a = 1;\nconst b = 2;", `场景 ① 脏 text/html="typescript" 必须保留完整 text/plain，实际：${JSON.stringify(report.s1Text)}`);
  assert.equal(report.s2Text, "line1\n  line2\nline3", `场景 ② <pre><code> 多行代码必须保留换行与缩进，实际：${JSON.stringify(report.s2Text)}`);
  assert.equal(report.s3Text, "第一行\n第二行", `场景 ③ <div><br></div> 必须保留换行，实际：${JSON.stringify(report.s3Text)}`);
  assert.deepEqual(report.s4AfterInsert, { text: "前中间后", hasGoal: true }, "场景 ④ 含前置 goalBadge 时必须精确在光标处插入不偏移");
  assert.deepEqual(report.s4AfterUndo, { text: "前后", hasGoal: true }, "场景 ④ 单步撤回必须完整恢复原文档");
  assert.equal(report.s5RichSkillCount, 1, "场景 ⑤ 合法芯片 Ctrl+V 必须还原原子节点");
  assert.equal(report.s5PlainShiftKeyType, "undefined", "真实浏览器 ClipboardEvent.shiftKey 应为 undefined");
  assert.equal(report.s5PlainSkillCount, 0, "场景 ⑤ Ctrl+Shift+V 必须强制纯文本，原子节点数为 0");
  assert.equal(report.s5PlainText, "Demo");
  assert.equal(report.s6AfterFallback.hasGoal, true, "场景 ⑥ >=5000 字异步回退插入不得破坏前置 goalBadge");
  assert.equal(report.s6AfterFallback.text, `前${"X".repeat(report.longPayloadLen)}后`, "场景 ⑥ >=5000 字异步回退必须按快照 pmRangeBefore 精确插入不偏移");
  assert.deepEqual(report.s6AfterUndo, { text: "前后", hasGoal: true }, "场景 ⑥ >=5000 字异步回退插入必须支持单步撤回");
  assert.equal(report.editDirtyText, "const e = 1;\nconst f = 2;", "场景 ⑦ useMessageEditRichEditor 脏 HTML 粘贴必须保留纯文本多行");
  assert.equal(report.editPreText, "edit1\n  edit2", "场景 ⑦ useMessageEditRichEditor <pre><code> 粘贴必须保留换行与缩进");
  assert.equal(report.editRichSkills, 1, "场景 ⑦ useMessageEditRichEditor 普通 Ctrl+V 合法芯片必须还原原子节点");
  assert.equal(report.editShiftPlainSkills, 0, "场景 ⑦ useMessageEditRichEditor Ctrl+Shift+V 必须强制纯文本");
  assert.equal(report.editShiftPlainText, "Demo");
  assert.equal(report.s8GoalShiftHasGoal, false, "场景 ⑧a PromptComposer 对空 plain + goalBadge HTML 按 Ctrl+Shift+V 必须阻止穿透 DOMParser 插入原子徽章");
  assert.equal(report.editGoalShiftInserted, false, "场景 ⑧b MessageEditInline 对空 plain + goalBadge HTML 按 Ctrl+Shift+V 严禁穿透插入被禁止的 goalBadge");
  assert.equal(report.editEmptyPlainExternalText, "", "场景 ⑧b MessageEditInline 对空 plain + 外部纯 HTML 粘贴严禁泄漏外部标签文本");
  assert.equal(report.editEmptyPlainChipShiftSkills, 0, "场景 ⑧b MessageEditInline 对空 plain + 芯片 HTML 按 Ctrl+Shift+V 严禁穿透还原原子芯片");
  assert.equal(report.s8ExternalOnlyText, "keep", "场景 ⑧c PromptComposer 对空 plain 外部纯 HTML 粘贴必须阻止解析外部标签或误删当前选区");
  const expectedBlankLineCode = "fn a() {}\n\nfn b() {}\n\n\n  return 1;";
  assert.equal(
    report.s9ComposerBlankLinesText,
    expectedBlankLineCode,
    `场景 ⑨a PromptComposer 纯文本（html=""）粘贴含连续空行与缩进必须逐字符保真，实际：${JSON.stringify(report.s9ComposerBlankLinesText)}`,
  );
  assert.equal(report.s9ComposerBlankLinesAfterUndo, "", "场景 ⑨a PromptComposer 纯文本连续空行粘贴必须支持单步 Ctrl+Z 撤回");
  assert.equal(
    report.editBlankLinesText,
    expectedBlankLineCode,
    `场景 ⑨b MessageEditInline 纯文本（html=""）粘贴含连续空行与缩进必须逐字符保真，实际：${JSON.stringify(report.editBlankLinesText)}`,
  );
  assert.equal(report.editBlankLinesAfterUndo, "", "场景 ⑨b MessageEditInline 纯文本连续空行粘贴必须支持单步 Ctrl+Z 撤回");
  assert.equal(report.s10ReadOnlyFoldCalls, 0, "场景 ⑩ 只读态粘贴 >=5000 字不得触发第 ③ 级 foldAsync 折叠");
  assert.equal(report.s10ReadOnlyHandled, false, "场景 ⑩ 只读态粘贴 >=5000 字 handlePastedTextAndMentions 必须返回 false");
  assert.equal(report.s10ReadOnlyPrevented, false, "场景 ⑩ 只读态粘贴 >=5000 字不得调用 preventDefault() 拦截");
});
