// Node 22 原生 TypeScript 测试模块加载辅助 + 共享工作区 React 19 Island 无头 Chromium 测试宿：
// 1. 幂等注册单次 registerHooks，补全 packages/elves-ui 与 apps/elves-workspace 内部无扩展名相对导入；
// 2. 提供 createSharedWorkspaceIslandBrowser()，在严格 CSP 与真实样式表下挂载生产 /app/workspace-islands.js，
//    供 remote-access / settings 等多个回归测试文件共享复用，消除重复样板代码。

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchHeadlessBrowser, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable } from "./harness-browser-launcher.mjs";
import { serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const HARNESS_ASSET_ROOT = path.join(REPO_ROOT, "assets/harness");

// 与 crates/elves-assets/src/lib.rs（2026-12-16 D8 选项 A）保持一致的生产 CSP
const STRICT_CSP =
  "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self'; " +
  "style-src-attr 'unsafe-inline'; style-src-elem 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; " +
  "base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

const ISLAND_HARNESS_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Elves Workspace Island Harness</title>
  <link rel="stylesheet" href="/style.css">
  <link rel="stylesheet" href="/app/workspace-islands.css">
</head>
<body>
  <main id="island-host" class="workspace-island-host"></main>
  <script type="module" src="/__workspace_island_harness.js"></script>
</body>
</html>`;

const ISLAND_HARNESS_JS = `
import { mountIsland, workspaceStores } from "/app/workspace-islands.js";

const runtimeErrors = [];
const cspViolations = [];
document.addEventListener("securitypolicyviolation", ev => {
  cspViolations.push({ directive: ev.violatedDirective, blockedURI: ev.blockedURI });
});
window.addEventListener("error", ev => runtimeErrors.push(String(ev.message || ev.error)));
window.addEventListener("unhandledrejection", ev => runtimeErrors.push(String(ev.reason)));

document.addEventListener("pointerdown", ev => {
  const overlay = workspaceStores.overlay.getState();
  if (!overlay.hasOpenOverlay()) return;
  const path = typeof ev.composedPath === "function" ? ev.composedPath() : null;
  if (!overlay.containsEventPath(path, ev.target)) {
    overlay.closeTopReactOverlay("outside");
  }
});
document.addEventListener("keydown", ev => {
  if (ev.key === "Escape" && !ev.isComposing) {
    if (workspaceStores.closeTopReactOverlay("escape")) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
  }
}, true);

let currentHandle = null;

function setReactInputValue(el, value) {
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

window.__ISLAND__ = {
  runtimeErrors,
  cspViolations,
  setReactInputValue,
  async ensureRuntime() {
    return { mountIsland, workspaceStores };
  },
  getOverlayStore() {
    return workspaceStores.overlay;
  },
  async mount(islandId, props = {}, hostClass = "workspace-island-host") {
    if (currentHandle) {
      currentHandle.unmount();
      currentHandle = null;
    }
    runtimeErrors.length = 0;
    cspViolations.length = 0;
    const host = document.getElementById("island-host");
    host.className = hostClass;
    host.style.height = "100vh";
    host.style.width = "100vw";
    host.replaceChildren();
    currentHandle = mountIsland(host, islandId, props);
    return true;
  },
  unmount() {
    if (currentHandle) {
      currentHandle.unmount();
      currentHandle = null;
    }
    document.getElementById("island-host")?.replaceChildren();
  },
};
`;

let hooksRegistered = false;

export function ensureWorkspaceTsHooks() {
  if (hooksRegistered) return;
  hooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.includes("?worker&url") || specifier.endsWith("?url")) {
        return { url: "data:text/javascript,export default '';", shortCircuit: true };
      }
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
          const parentDir = path.dirname(fileURLToPath(context.parentURL));
          const tsCandidate = path.resolve(parentDir, `${specifier}.ts`);
          if (existsSync(tsCandidate)) {
            return nextResolve(pathToFileURL(tsCandidate).href, context);
          }
          const indexTsCandidate = path.resolve(parentDir, specifier, "index.ts");
          if (existsSync(indexTsCandidate)) {
            return nextResolve(pathToFileURL(indexTsCandidate).href, context);
          }
        }
        throw error;
      }
    },
  });
}

export async function importWorkspaceModule(relativePath) {
  ensureWorkspaceTsHooks();
  return import(pathToFileURL(path.join(REPO_ROOT, relativePath)).href);
}

/** 用包自引用锁定一个不存在的 TypeScript 入口，避免从上级 node_modules 或 NODE_PATH 借到真实 TypeScript。 */
export function missingTypeScriptPackage(t) {
  const root = path.join(REPO_ROOT, "temp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(path.join(root, "missing-typescript-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = path.join(dir, "package.json");
  writeFileSync(pkg, JSON.stringify({ name: "typescript", exports: "./missing.cjs" }));
  return pkg;
}

/**
 * 创建可被单个测试文件内多条用例复用的真实无头 Chromium + 严格 CSP Island 宿主。
 * 统一经 harness-browser-launcher 无窗口启动，支持挂接各页面生产构建产物 /app/workspace-islands.js。
 */
export async function createSharedWorkspaceIslandBrowser({ prefix = "elves-island-test-" } = {}) {
  const exe = await findHeadlessBrowserExecutable();
  if (!exe) {
    throw new Error("未检测到可用的无头 Chromium/Chrome/Edge，无法运行工作区 React Island 浏览器测试");
  }
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    if (pathname === "/" || pathname === "/__workspace_island_harness.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": STRICT_CSP });
      res.end(ISLAND_HARNESS_HTML);
      return;
    }
    if (pathname === "/__workspace_island_harness.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Content-Security-Policy": STRICT_CSP });
      res.end(ISLAND_HARNESS_JS);
      return;
    }
    res.setHeader("Content-Security-Policy", STRICT_CSP);
    await serveHarnessStaticAsset(res, pathname, {
      assetRoot: HARNESS_ASSET_ROOT,
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const browser = await launchHeadlessBrowser(exe, { prefix, windowSize: "1280,860" });
  const { cdp } = browser;
  try {
    await cdp.send("Page.navigate", { url: `${baseUrl}/__workspace_island_harness.html` });
    await waitForPageCondition(cdp, "Boolean(window.__ISLAND__)", { timeoutMs: 8000 });
    await cdp.eval("window.__ISLAND__.ensureRuntime()");
  } catch (error) {
    try {
      await browser.close();
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
    throw error;
  }

  return {
    cdp,
    baseUrl,
    waitFor(expr, timeoutMs = 6000) {
      return waitForPageCondition(cdp, expr, { timeoutMs });
    },
    async reset() {
      await cdp.eval(`(() => {
        window.__ISLAND__?.unmount();
        document.documentElement.removeAttribute("data-has-background");
        document.documentElement.dataset.theme = "light";
      })()`);
    },
    async close() {
      try {
        await browser.close();
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    },
  };
}

export function createFakeIndexedDb(stores = {}, beforeCommit = null, hooks = {}) {
  const db = {
    onversionchange: null,
    objectStoreNames: {
      contains: name => Object.hasOwn(stores, name),
    },
    createObjectStore(name) {
      if (!Object.hasOwn(stores, name)) stores[name] = new Map();
      hooks.onCreateObjectStore?.(name);
      return stores[name];
    },
    close() {
      hooks.onClose?.();
    },
    transaction(_names, mode = "readwrite") {
      hooks.onTransaction?.(mode);
      const gate = typeof beforeCommit === "function" ? beforeCommit(mode) : null;
      let settled = false;
      let pendingReqs = 0;
      const finish = () => {
        if (settled || pendingReqs > 0) return;
        settled = true;
        tx.oncomplete?.();
      };
      const tryComplete = () => {
        if (settled || pendingReqs > 0) return;
        if (!beforeCommit) {
          settled = true;
          queueMicrotask(() => tx.oncomplete?.());
        } else if (gate) {
          gate.then(() => queueMicrotask(finish));
        } else {
          queueMicrotask(finish);
        }
      };
      const scheduleRead = result => {
        const req = { result, onsuccess: null };
        pendingReqs++;
        queueMicrotask(() => {
          req.onsuccess?.();
          pendingReqs--;
          tryComplete();
        });
        return req;
      };
      const tx = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        error: null,
        abort() {
          if (settled) return;
          settled = true;
          queueMicrotask(() => tx.onabort?.());
        },
        objectStore(name) {
          const map = stores[name];
          return {
            get(key) {
              return scheduleRead(map.get(key));
            },
            getAll() {
              return scheduleRead([...map.values()]);
            },
            put(value, key) {
              map.set(key, value);
              return {};
            },
            delete(key) {
              map.delete(key);
              return {};
            },
            clear() {
              map.clear();
              return {};
            },
          };
        },
      };
      queueMicrotask(tryComplete);
      return tx;
    },
  };
  return {
    open() {
      hooks.onOpen?.(db);
      const req = { result: db, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => {
        const openError = typeof hooks.nextOpenError === "function" ? hooks.nextOpenError() : null;
        if (openError) {
          req.error = openError;
          req.onerror?.();
          return;
        }
        if (hooks.upgradeNeeded) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}
