import "./harness-test-safety.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { withWebScript as withWebScriptAtRoot } from "./fixtures/logic-parity-test-helpers.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";

const WEB_ROOT = resolve(import.meta.dirname, "../apps/elves/web");
const withWebScript = (relPath, globals, fn) => withWebScriptAtRoot(WEB_ROOT, relPath, globals, fn);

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

test("Android 容器冷启动不会残留「正在加载远程会话…」，且 SW 浏览器默认使用中性文案", async () => {
  for (const scenario of [
    { label: "Android 容器", android: true, expectedText: "正在加载工作区…", expectedRetryHidden: true, expectedAux: undefined },
    { label: "支持 SW 的浏览器", android: false, expectedText: "正在加载工作区…", expectedRetryHidden: false, expectedAux: undefined },
    {
      label: "支持 SW 但离线",
      android: false,
      online: false,
      expectedText: "网络暂不可用，请联网后检查网页更新。",
      expectedRetryHidden: false,
      expectedAux: "true",
    },
  ]) {
    const status = { textContent: "" };
    const recovery = { open: false };
    const retry = { hidden: false, disabled: false, textContent: "", addEventListener() {} };
    const loading = {
      dataset: {},
      querySelector: selector => {
        if (selector === "#initial-loading-status") return status;
        if (selector === "#initial-loading-recovery") return recovery;
        if (selector === "#initial-cache-retry") return retry;
        return null;
      },
    };
    const host = { addEventListener() {}, dispatchEvent() {} };
    await withHarnessMocks(
      { "platform.js": { isAndroidContainer: () => scenario.android } },
      async loader => {
        await loader.importModule("pwa.js");
        assert.doesNotMatch(status.textContent, /正在加载远程会话/, `${scenario.label}不得显示“正在加载远程会话…”`);
        assert.equal(status.textContent, scenario.expectedText, scenario.label);
        assert.equal(retry.hidden, scenario.expectedRetryHidden, `${scenario.label}重试按钮显隐不符`);
        assert.equal(loading.dataset.auxVisible, scenario.expectedAux, `${scenario.label}辅助槽显隐标记不符`);
      },
      {
        globals: {
          window: host,
          top: host,
          document: {
            visibilityState: "visible",
            readyState: "complete",
            querySelector: selector => (selector === "#app > .initial-loading" ? loading : null),
            getElementById: () => null,
            addEventListener() {},
          },
          navigator: {
            onLine: scenario.online ?? true,
            ...(scenario.android
              ? {}
              : {
                  serviceWorker: {
                    register: () => Promise.resolve({}),
                    getRegistrations: () => Promise.resolve([]),
                    addEventListener() {},
                  },
                }),
          },
          isSecureContext: true,
          location: { protocol: "https:", origin: "https://elves.example", hostname: "elves.example" },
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
