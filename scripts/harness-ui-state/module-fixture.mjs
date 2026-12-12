import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHarnessModuleLoader } from "../harness-esm-loader.mjs";

const root = resolve(import.meta.dirname, "../../assets/harness");
const exportsByPath = new Map();
let pendingProbe = Promise.resolve();

function probeEnvironment() {
  const noop = () => {};
  const events = { addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true };
  const queries = { querySelector: () => null, querySelectorAll: () => [] };
  const node = () => ({
    ...events,
    ...queries,
    nodeType: 1,
    tagName: "DIV",
    dataset: {},
    attributes: new Map(),
    style: { setProperty: noop, removeProperty: noop },
    classList: { add: noop, remove: noop, toggle: () => false, contains: () => false },
    setAttribute: noop,
    getAttribute: () => null,
    removeAttribute: noop,
    append: noop,
    appendChild: x => x,
    replaceChildren: noop,
    remove: noop,
    contains: () => false,
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  });
  const document = {
    ...events,
    ...queries,
    hidden: false,
    visibilityState: "visible",
    readyState: "complete",
    activeElement: null,
    documentElement: node(),
    head: node(),
    body: node(),
    getElementById: () => null,
    createElement: node,
    createElementNS: node,
    createDocumentFragment: node,
    createTextNode: text => ({ nodeType: 3, textContent: String(text || "") }),
  };
  const location = {
    href: "http://127.0.0.1:45223/",
    origin: "http://127.0.0.1:45223",
    protocol: "http:",
    host: "127.0.0.1:45223",
    hostname: "127.0.0.1",
    port: "45223",
    pathname: "/",
    search: "",
    hash: "",
  };
  const storage = { length: 0, key: () => null, getItem: () => null, setItem: noop, removeItem: noop, clear: noop };
  const globals = {
    document,
    location,
    localStorage: storage,
    sessionStorage: storage,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    getComputedStyle: () => ({ getPropertyValue: () => "", fontSize: "14px" }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
    setTimeout: () => 0,
    clearTimeout: noop,
    setInterval: () => 0,
    clearInterval: noop,
  };
  const window = { ...globals, ...events, innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1 };
  Object.assign(window, { window, self: window, top: window });
  return {
    ...globals,
    window,
    self: window,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
    IntersectionObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    HTMLElement: class {},
    Element: class {},
    Node: class {},
    EventSource: { CONNECTING: 0, OPEN: 1, CLOSED: 2 },
  };
}

function exportKind(value) {
  if (typeof value === "function") {
    return Object.getOwnPropertyDescriptor(value, "prototype")?.writable === false ? "class" : "function";
  }
  if (value instanceof Map) return "map";
  if (value instanceof Set) return "set";
  if (value instanceof WeakMap) return "weakmap";
  return "value";
}

// 只缓存真实 ESM 的具名导出类型。探测临时占用全局对象，须串行执行并原样恢复描述符。
async function probe(file) {
  const saved = [];
  try {
    for (const [key, value] of Object.entries(probeEnvironment())) {
      saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true, enumerable: true });
    }
    const module = await import(pathToFileURL(file).href);
    return Object.keys(module)
      .filter(name => name !== "default")
      .map(name => [name, exportKind(module[name])]);
  } finally {
    for (const [key, descriptor] of saved.reverse()) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

function exportTypes(spec) {
  const file = resolve(root, spec.replace(/^\/+/, ""));
  if (!exportsByPath.has(file)) {
    if (!/\.m?js$/i.test(file) || !existsSync(file)) return [];
    const result = pendingProbe.then(() => probe(file));
    exportsByPath.set(file, result);
    pendingProbe = result.then(
      () => {},
      () => {
        exportsByPath.delete(file);
      },
    );
  }
  return exportsByPath.get(file);
}

function placeholder(kind, mode, noop) {
  if (mode === "noop" || kind === "function") return noop;
  if (kind === "class") return mode === "classes" ? class {} : noop;
  if (kind === "map") return new Map();
  if (kind === "set") return new Set();
  if (kind === "weakmap") return new WeakMap();
  return undefined;
}

// 保留分片的导出补全和清理策略；回调失败也要立即归还这一层全局对象。
export function bindHarnessMocks(createLoader) {
  return async (mocks, fn, options = {}) => {
    const loader = createLoader({ ...options, mocks });
    try {
      return await fn(loader);
    } finally {
      loader.dispose();
    }
  };
}

// 保留用例显式声明的边界、getter 和各分片原有的补全策略，未声明的模块一律走真实加载器。
export function boundaryLoader({ noop, mode = "noop", defaults, registerCleanup }) {
  return ({ mocks = {}, ...options } = {}) => {
    const local = !options.assetRoot || resolve(options.assetRoot) === root;
    const prepared = {};
    for (const [spec, value] of Object.entries(mocks)) {
      if (!local || (mode !== "noop" && (!value || typeof value !== "object" || Array.isArray(value)))) {
        prepared[spec] = value;
        continue;
      }
      const target = (prepared[spec] = {});
      for (const source of [defaults?.(spec.replace(/^\/+/, "")), value]) {
        if (source && typeof source === "object")
          Object.defineProperties(target, Object.getOwnPropertyDescriptors(source));
      }
    }
    const loader = createHarnessModuleLoader({ ...options, mocks: prepared });
    async function completeExports() {
      for (const [spec, target] of Object.entries(prepared)) {
        if (!target || typeof target !== "object" || Array.isArray(target)) continue;
        for (const [key, kind] of await exportTypes(spec)) {
          if (!Object.hasOwn(target, key)) target[key] = placeholder(kind, mode, noop);
        }
      }
    }
    registerCleanup?.(() => loader.dispose());
    let ready;
    return {
      ...loader,
      async importModule(spec) {
        if (local) await (ready ??= completeExports());
        return loader.importModule(spec);
      },
    };
  };
}
