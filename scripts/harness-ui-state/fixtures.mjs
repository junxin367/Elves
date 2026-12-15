import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach } from "node:test";

// 分片入口和按名称筛选的同进程入口都要隔离清理栈；按注册的逆序还原嵌套的全局对象。
export function cleanupStack({ async: waitForCleanup = false } = {}) {
  const callbacks = [];
  afterEach(async () => {
    const errors = [];
    while (callbacks.length) {
      const cleanup = callbacks.pop();
      try {
        const result = cleanup();
        if (waitForCleanup || typeof result?.then === "function") await result;
      } catch (error) {
        errors.push(error);
      }
    }
    // 单个卸载失败也要继续还原其余环境，最后让当前用例报告清理错误。
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, `测试清理失败：${errors.map(error => error?.message ?? String(error)).join("；")}`);
  });
  return fn => {
    if (typeof fn === "function") callbacks.push(fn);
    return fn;
  };
}

export function missingTypeScriptPackage(t) {
  // 用包自引用锁定一个不存在的入口，避免从上级 node_modules 或 NODE_PATH 借到真实 TypeScript。
  const root = resolve(import.meta.dirname, "../../temp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "missing-typescript-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = join(dir, "package.json");
  writeFileSync(pkg, JSON.stringify({ name: "typescript", exports: "./missing.cjs" }));
  return pkg;
}

export function deferred() {
  return Promise.withResolvers();
}

export function operationErrorState(error) {
  const state = error?.operationState || error?.approvalState;
  if (error?.outcomeUnknown === true) return state === "pending" ? "pending" : "unknown";
  if (error?.notSubmitted === true || error?.notSent === true || state === "failed") return "failed";
  if (state === "pending" || state === "unknown") return state;
  return Number.isInteger(error?.code) && error.code >= 400 && error.code < 500 && error.code !== 408 ? "failed" : "unknown";
}

// 上传和失败恢复都会修改输入内容，文件列表和空目录不能跨用例共享。
export function localInputFixtures() {
  return [
    { kind: "file", name: "需求说明.txt", size: 3, files: [{ path: "需求说明.txt", data: "YWJj" }], directories: [] },
    {
      kind: "folder",
      name: "素材",
      size: 2,
      files: [{ path: "子目录/a.txt", data: "aGk=" }],
      directories: ["子目录", "空目录"],
    },
    { kind: "folder", name: "空文件夹", size: 0, files: [], directories: [] },
  ];
}

export function permissionRecord(id, settings, revision = "r1") {
  return {
    instanceId: id,
    backend: id.startsWith("claude:") ? "claude" : "codex",
    path: "/isolated/config",
    revision,
    settings,
    supportedModes: ["manual", "acceptEdits", "plan"],
  };
}

function storageView(initial, exposeRecords) {
  const records = new Map(Object.entries(initial));
  return {
    ...(exposeRecords ? { records } : {}),
    get length() {
      return records.size;
    },
    key(index) {
      return [...records.keys()][index] ?? null;
    },
    getItem(key) {
      return records.has(String(key)) ? records.get(String(key)) : null;
    },
    setItem(key, value) {
      records.set(String(key), String(value));
    },
    removeItem(key) {
      records.delete(String(key));
    },
    clear() {
      records.clear();
    },
  };
}

// 只有需要核对落盘数据的用例才暴露 records；保持浏览器存储的键、值字符串转换规则。
export function createMemoryStorage(initial = {}) {
  return storageView(initial, true);
}

export function createBrowserStorage(initial = {}) {
  return storageView(initial, false);
}

export function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

export function utf8JsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

export function nextTick() {
  return new Promise(resolve => setImmediate(resolve));
}

export async function flushMicrotasks(rounds = 20) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

export function withTestDocument(doc, run) {
  const previous = globalThis.document;
  globalThis.document = doc;
  try {
    return run();
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
}

export function recordingFetch(fetchResponse) {
  const calls = [];
  return {
    calls,
    async fetch(url, options) {
      const call = { path: new URL(url).pathname, options };
      calls.push(call);
      return fetchResponse(call, calls.length);
    },
  };
}

export function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export const noop = () => {};
export const asyncNoop = async () => {};

// 队列与会话占用场景模拟远程网页，不能复用 localWindow 的本机地址。
export function remoteLocation() {
  return { origin: "http://127.0.0.1:45222", href: "http://127.0.0.1:45222/", pathname: "/", search: "", hash: "" };
}

export function remoteBrowserGlobals(makeEl, overrides = {}, missingElement = () => null) {
  const body = makeEl("body");
  const document = {
    hidden: false,
    body,
    documentElement: makeEl("html"),
    activeElement: body,
    createElement: tag => makeEl(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
    getElementById: id => body.querySelector(`#${id}`) || missingElement(),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener: noop,
    removeEventListener: noop,
    ...overrides.document,
  };
  const window = {
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    ...overrides.window,
  };
  return {
    document,
    window,
    location: overrides.location || remoteLocation(),
    history: { state: null, replaceState: noop, pushState: noop, ...overrides.history },
    navigator: { onLine: true, ...overrides.navigator },
    sessionStorage: overrides.sessionStorage || createMemoryStorage(),
    localStorage: overrides.localStorage || createMemoryStorage(),
    matchMedia: window.matchMedia,
    EventSource: overrides.EventSource || { OPEN: 1, CONNECTING: 0, CLOSED: 2 },
    requestAnimationFrame:
      overrides.requestAnimationFrame ||
      (fn => {
        fn();
        return 1;
      }),
    cancelAnimationFrame: overrides.cancelAnimationFrame || noop,
    ResizeObserver:
      overrides.ResizeObserver ||
      class {
        observe() {}
        disconnect() {}
      },
    ...overrides.extra,
  };
}

const RealDate = Date;

export function createFakeClock(initialNow = 1000, { getHours, getTimezoneOffset } = {}) {
  let now = initialNow;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(now);
      else super(...args);
    }
    static now() {
      return now;
    }
    getHours() {
      return typeof getHours === "function" ? getHours() : super.getHours();
    }
    getTimezoneOffset() {
      return typeof getTimezoneOffset === "function" ? getTimezoneOffset() : super.getTimezoneOffset();
    }
  }
  return {
    Date: FakeDate,
    performance: { now: () => now },
    now: () => now,
    advance(ms) {
      now += ms;
    },
    setNow(next) {
      now = next;
    },
  };
}

export function createFakeTimers(record = entry => entry) {
  const timers = new Map();
  let sequence = 0;
  function schedule(callback, delay, interval) {
    const id = ++sequence;
    timers.set(id, record({ id, callback, delay, interval }));
    return id;
  }
  function cancel(id) {
    timers.delete(id);
  }
  return {
    timers,
    setTimeout: (callback, delay = 0) => schedule(callback, delay, false),
    setInterval: (callback, delay = 0) => schedule(callback, delay, true),
    clearTimeout: cancel,
    clearInterval: cancel,
  };
}

export function localWindow() {
  return {
    location: {
      href: "http://127.0.0.1:45223/",
      origin: "http://127.0.0.1:45223",
      pathname: "/",
      search: "",
      hash: "",
    },
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
  };
}

export function localPage(windowOverrides = {}) {
  const document = {
    documentElement: { dataset: {}, style: {} },
    head: { append: noop },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
  };
  return { document, window: { ...localWindow(), ...windowOverrides } };
}

// 诊断与主题场景共用消息记录；两边分别提供自己的时钟、定时器和模块清理策略。
export async function diagnosticsFixture(load, clock, timers, { android = true, extraGlobals = {}, extraMocks = {} }) {
  const logs = [];
  const bridgeMessages = [];
  const bridgeListeners = new Map();
  const documentListeners = new Map();
  const windowListeners = new Map();
  const events = listeners => ({
    addEventListener: (type, callback) => listeners.set(type, callback),
    removeEventListener: type => listeners.delete(type),
  });
  const document = {
    hidden: false,
    cookie: "",
    ...events(documentListeners),
    documentElement: {
      dataset: {},
      classList: { add: noop, remove: noop },
      getAnimations: () => [],
      style: { setProperty: noop, getPropertyValue: () => "" },
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const window = { location: new URL("https://diagnostics.example/"), ...events(windowListeners) };
  const loader = load({
    globals: {
      Date: clock.Date,
      performance: clock.performance,
      location: window.location,
      window,
      document,
      navigator: { onLine: true },
      addEventListener: window.addEventListener,
      removeEventListener: window.removeEventListener,
      setTimeout: timers.setTimeout,
      setInterval: timers.setInterval,
      clearTimeout: timers.clearTimeout,
      clearInterval: timers.clearInterval,
      ElvesAndroid: {
        addEventListener: (type, cb) => bridgeListeners.set(type, cb),
        postMessage(text) {
          const message = JSON.parse(text);
          if (message.type === "diagnostics-log") logs.push(message.event);
          else bridgeMessages.push(message);
        },
      },
      ...extraGlobals,
    },
    mocks: {
      "platform.js": {
        isAndroidContainer: () => android,
        getAndroidAppInfo: async () => ({ diagnosticsVersion: 1, requestRoutingVersion: 2 }),
        subscribeAndroidAmbientLight: noop,
        syncAndroidSystemBars: noop,
      },
      ...extraMocks,
    },
  });
  const diagMod = await loader.importModule("diagnostics.js");
  await Promise.resolve();
  await Promise.resolve();
  return {
    loader,
    diagMod,
    document,
    logs,
    timers: timers.timers,
    documentListeners,
    windowListeners,
    bridgeMessages,
    bridgeListeners,
    advance: ms => clock.advance(ms),
    now: () => clock.now(),
  };
}

export function fixtureLoader(create, registerCleanup) {
  return options => {
    const loader = create(options);
    registerCleanup(() => loader.dispose());
    return loader;
  };
}

// 保留双向读写的实时绑定，不能把状态对象在初始化时复制一份。
export function readOnlyState(state, keys) {
  const view = {};
  for (const key of keys) {
    Object.defineProperty(view, key, { configurable: true, enumerable: true, get: () => state[key] });
  }
  return view;
}

export function linkState(target, state, keys) {
  for (const key of keys) {
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      get: () => state[key],
      set: value => {
        state[key] = value;
      },
    });
  }
}

// 这几个字段走真实状态模块的读写接口，不能用对象展开把它们变成初始化时的快照。
export function linkSessionState(target, state, keys = ["session", "connected", "busy", "stopping"]) {
  const bindings = {
    get session() {
      return state.session;
    },
    set session(value) {
      state.setSession(value);
    },
    get connected() {
      return state.getConnected();
    },
    set connected(value) {
      state.setConnected(value);
    },
    get sidebar() {
      return state.getSidebar();
    },
    set sidebar(value) {
      state.setSidebar(value);
    },
    get busy() {
      return state.getBusy();
    },
    set busy(value) {
      state.setBusy(value);
    },
    get stopping() {
      return state.getStopping();
    },
    set stopping(value) {
      state.setStopping(value);
    },
  };
  for (const key of keys) {
    Object.defineProperty(target, key, Object.getOwnPropertyDescriptor(bindings, key));
  }
}
