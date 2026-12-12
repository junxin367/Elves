import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { withHarnessMocks } from "./harness-esm-loader.mjs";

const WEB_ROOT = resolve(import.meta.dirname, "../apps/elves/web");

// apps/elves/web/*.js 是无 import/export 的浏览器传统脚本；按 harnessLoader 查询串强制以 ESM 格式加载，
// 使每次测试实例按 URL 隔离执行而不落入 CJS require.cache，零 vm / 源码切片依赖。
async function withWebScript(relPath, globals, fn) {
  const hook = registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith("file:") && url.includes("harnessLoader=")) {
        const clean = new URL(url);
        clean.search = "";
        const filePath = resolve(fileURLToPath(clean));
        const normalizedRoot = process.platform === "win32" ? WEB_ROOT.toLowerCase() : WEB_ROOT;
        const normalizedFile = process.platform === "win32" ? filePath.toLowerCase() : filePath;
        if (normalizedFile.startsWith(normalizedRoot)) {
          return { format: "module", source: readFileSync(filePath, "utf8"), shortCircuit: true };
        }
      }
      return nextLoad(url, context);
    },
  });
  try {
    return await withHarnessMocks(
      {},
      async loader => {
        await loader.importModule(relPath);
        return fn(loader);
      },
      { assetRoot: WEB_ROOT, globals },
    );
  } finally {
    hook.deregister();
  }
}

async function withStartupPage(fn) {
  const calls = [];
  const nodes = new Map();
  const timers = [];
  for (const id of ["retry", "status", "version"]) {
    const classes = new Set();
    nodes.set(`#${id}`, {
      textContent: "",
      hidden: false,
      disabled: false,
      events: {},
      addEventListener(name, callback) {
        this.events[name] = callback;
      },
      classList: {
        add: name => classes.add(name),
        toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
        contains: name => classes.has(name),
      },
    });
  }
  let resolveState;
  const pending = new Promise(resolve => {
    resolveState = resolve;
  });
  return withWebScript(
    "app.js",
    {
      document: { querySelector: selector => nodes.get(selector) },
      setInterval: callback => timers.push(callback),
      clearInterval() {},
      window: {
        addEventListener() {},
        __TAURI__: {
          core: {
            invoke: (command, payload) => {
              calls.push({ command, payload });
              return command === "client_startup_state" ? pending : Promise.resolve();
            },
          },
        },
      },
    },
    () =>
      fn({
        nodes,
        calls,
        timers,
        async load(value) {
          resolveState({ version: "0.8.0", starting: false, error: null, ...value });
          await nextTurn();
        },
      }),
  );
}

test("Elves 启动页不读取旧远程地址，也不要求连接或访问密钥", async () => {
  await withStartupPage(async page => {
    await page.load({ serverUrl: "https://old.example/", autoConnect: true });
    assert.deepEqual(
      page.calls.map(call => call.command),
      ["client_startup_state"],
    );
    assert.equal(page.nodes.get("#retry").hidden, true);
  });
  const html = await readFile(new URL("../apps/elves/web/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /server-url|connection-form|access-key/);
});

test("远程会话关闭不阻挡 Elves 打开本机 Harness", async () => {
  await withStartupPage(async page => {
    await page.load({ remoteAccessEnabled: false, starting: true });
    assert.match(page.nodes.get("#status").textContent, /Elves 工作区/);
    assert.equal(page.nodes.get("#retry").hidden, true);
    assert.ok(page.calls.every(call => call.command !== "connect_remote"));
  });
});

test("本机初始化失败只显示具体原因和重试，不自动重复启动", async () => {
  await withStartupPage(async page => {
    await page.load({ error: "Harness 端口被占用" });
    assert.equal(page.nodes.get("#status").textContent, "Harness 端口被占用");
    assert.equal(page.nodes.get("#retry").hidden, false);
    assert.equal(page.calls.filter(call => call.command === "client_retry_startup").length, 0);
    await page.nodes.get("#retry").events.click();
    assert.equal(page.calls.filter(call => call.command === "client_retry_startup").length, 1);
  });
});

test("Windows 普通 HTTP 使用原生资源缓存，并在前台请求结束后恢复后台检查", async () => {
  const calls = [];
  const windowEvents = new Map();
  const timers = [];
  let now = 1000;
  const document = {
    visibilityState: "visible",
    querySelector: () => null,
    getElementById: () => null,
    addEventListener() {},
  };
  const host = {
    addEventListener: (name, callback) => windowEvents.set(name, callback),
    dispatchEvent() {},
    __TAURI__: {
      core: {
        invoke: (command, payload) => {
          calls.push({ command, payload });
          return Promise.resolve({
            status: command === "client_cache_refresh" ? "waiting" : "ready",
            version: "a".repeat(64),
            message: "客户端网页资源已缓存",
          });
        },
      },
    },
  };
  await withHarnessMocks(
    { "platform.js": { isAndroidContainer: () => false } },
    async loader => {
      const pwa = await loader.importModule("pwa.js");
      assert.equal(pwa.getPwaCacheState().status, "ready");
      windowEvents.get("elves-app-ready")();
      await nextTurn();
      assert.equal(calls[0].command, "client_cache_status");
      const release = pwa.beginPwaForegroundWork();
      assert.equal(calls.at(-1).command, "client_cache_activity");
      assert.equal(calls.at(-1).payload.busy, true);
      release();
      now += 2100;
      timers.findLast(timer => !timer.canceled).callback();
      assert.equal(calls.at(-1).payload.busy, false);
      await pwa.retryPwaCache();
      assert.equal(pwa.getPwaCacheState().status, "waiting");
      assert.ok(calls.some(call => call.command === "client_cache_refresh"));
    },
    {
      globals: {
        __ELVES_NATIVE_RESOURCES__: { version: 1 },
        window: host,
        document,
        navigator: { onLine: true },
        isSecureContext: false,
        location: { protocol: "http:", origin: "http://127.0.0.1:49123", hostname: "127.0.0.1" },
        Date: class extends Date {
          static now() {
            return now;
          }
        },
        CustomEvent: class {
          constructor(type, options) {
            this.type = type;
            this.detail = options?.detail;
          }
        },
        setTimeout: (callback, delay) => {
          const timer = { callback, delay };
          timers.push(timer);
          return timer;
        },
        clearTimeout: timer => {
          if (timer) timer.canceled = true;
        },
      },
    },
  );
});

test("Elves 桌面端与子 frame 绝不注册 Service Worker，且桌面端主动注销旧残留 SW", async () => {
  for (const scenario of [
    { label: "Tauri 桌面端无原生缓存标记", desktop: true, subframe: false },
    { label: "同源子 frame", desktop: false, subframe: true },
  ]) {
    let registerCalls = 0;
    let unregistered = 0;
    const windowEvents = new Map();
    const host = {
      addEventListener: (name, callback) => windowEvents.set(name, callback),
      dispatchEvent() {},
      ...(scenario.desktop ? { __TAURI__: { core: { invoke: () => Promise.resolve({}) } } } : {}),
    };
    await withHarnessMocks(
      { "platform.js": { isAndroidContainer: () => false } },
      async loader => {
        const pwa = await loader.importModule("pwa.js");
        await pwa.retryPwaCache();
        await nextTurn();
        assert.equal(registerCalls, 0, `${scenario.label}不得注册 /sw.js`);
        assert.equal(pwa.getPwaCacheState().status, "unsupported", scenario.label);
        assert.equal(unregistered, scenario.desktop ? 2 : 0, `${scenario.label}注销残留 SW 预期不符`);
      },
      {
        globals: {
          window: host,
          top: scenario.subframe ? {} : host,
          document: {
            visibilityState: "visible",
            readyState: "complete",
            querySelector: () => null,
            getElementById: () => null,
            addEventListener() {},
          },
          navigator: {
            onLine: true,
            serviceWorker: {
              register: () => {
                registerCalls++;
                return Promise.resolve({});
              },
              getRegistrations: () =>
                Promise.resolve([
                  {
                    unregister: () => {
                      unregistered++;
                      return Promise.resolve(true);
                    },
                  },
                ]),
              addEventListener() {},
            },
          },
          isSecureContext: true,
          location: { protocol: "http:", origin: "http://127.0.0.1:45223", hostname: "127.0.0.1" },
          CustomEvent: class {
            constructor(type, options) {
              this.type = type;
              this.detail = options?.detail;
            }
          },
          setTimeout: () => 1,
          clearTimeout() {},
        },
      },
    );
  }
});
