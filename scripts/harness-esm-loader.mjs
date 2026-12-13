// Harness 原生 ESM 测试加载器（基于 Node 22 同步 module.registerHooks，零实验标志、零源码切片）：
// 为 assets/harness/** 提供按测试实例完全隔离的模块图与边界依赖 Mock，
// 替代历史上基于字符串切片 + node:vm 的 scripts/harness-source.mjs。

import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
// 自动安装全进程 node:assert 防 myersDiff O(N²) 堆外 OOM 安全守卫，覆盖所有经由本加载器运行的测试文件。
import "./harness-test-safety.mjs";

const DEFAULT_ASSET_ROOT = resolve(import.meta.dirname, "../assets/harness");
const DEFAULT_ASSET_ROOT_KEY = canonicalPathKey(DEFAULT_ASSET_ROOT);
const REGISTRY_SYMBOL = Symbol.for("elves.harness.esmLoader.registry");
const CONFIG_REGISTRY_SYMBOL = Symbol.for("elves.harness.esmLoader.configs");
const DISPOSED_IDS_SYMBOL = Symbol.for("elves.harness.esmLoader.disposedIds");
const GLOBAL_STACKS_SYMBOL = Symbol.for("elves.harness.esmLoader.globalStacks");
const SINGLETON_HOOK_SYMBOL = Symbol.for("elves.harness.esmLoader.singletonHook");
const LOADER_QUERY_KEY = "harnessLoader";

// 仅缓存仓库默认 assets/harness/** 下已由 Node 原生解析与读取确认的静态 ESM 源码与格式：
// 单次测试进程内生产前端源码只读不变，每个 loader 实例仍使用唯一 ?harnessLoader=instanceId 独立求值，
// 避免每轮重复触发 getPackageScopeConfig / detectModuleFormat / 磁盘 readFileSync；自定义 assetRoot 不进缓存。
const staticResolveCache = new Map();
const staticSourceCache = new Map();

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_WORDS = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);
const FUNCTION_BUILTIN_PROPS = new Set(["length", "name", "prototype", "arguments", "caller"]);

let loaderSeq = 0;

function getRegistry() {
  if (!(globalThis[REGISTRY_SYMBOL] instanceof Map)) {
    globalThis[REGISTRY_SYMBOL] = new Map();
  }
  return globalThis[REGISTRY_SYMBOL];
}

function getConfigRegistry() {
  if (!(globalThis[CONFIG_REGISTRY_SYMBOL] instanceof Map)) {
    globalThis[CONFIG_REGISTRY_SYMBOL] = new Map();
  }
  return globalThis[CONFIG_REGISTRY_SYMBOL];
}

function getDisposedIds() {
  if (!(globalThis[DISPOSED_IDS_SYMBOL] instanceof Set)) {
    globalThis[DISPOSED_IDS_SYMBOL] = new Set();
  }
  return globalThis[DISPOSED_IDS_SYMBOL];
}

function getGlobalStacks() {
  if (!(globalThis[GLOBAL_STACKS_SYMBOL] instanceof Map)) {
    globalThis[GLOBAL_STACKS_SYMBOL] = new Map();
  }
  return globalThis[GLOBAL_STACKS_SYMBOL];
}

function splitSpecifierSuffix(rawSpecifier) {
  const raw = String(rawSpecifier || "");
  const hashIdx = raw.indexOf("#");
  const beforeHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const hash = hashIdx >= 0 ? raw.slice(hashIdx) : "";
  const queryIdx = beforeHash.indexOf("?");
  const pathPart = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
  const search = queryIdx >= 0 ? beforeHash.slice(queryIdx) : "";
  return { pathPart, search, hash };
}

function extractExtraQueryParams(searchOrParams) {
  const params = searchOrParams instanceof URLSearchParams ? searchOrParams : new URLSearchParams(searchOrParams || "");
  const extra = [];
  for (const [key, value] of params.entries()) {
    if (key === LOADER_QUERY_KEY) continue;
    extra.push([key, value]);
  }
  return extra;
}

// 保留原 specifier 的查询参数（如动态导入的 ?retry=1 缓存击穿参数）与 hash，并统一写入当前实例的 harnessLoader 标记。
function applyLoaderTag(baseUrl, instanceId, extraParams = [], hash = "") {
  const tagged = new URL(baseUrl instanceof URL ? baseUrl.href : baseUrl);
  tagged.search = "";
  for (const [key, value] of extraParams) {
    if (key === LOADER_QUERY_KEY) continue;
    tagged.searchParams.append(key, value);
  }
  tagged.searchParams.set(LOADER_QUERY_KEY, instanceId);
  if (hash) {
    tagged.hash = hash;
  }
  return tagged;
}

// 全进程仅注册唯一一个同步 module.registerHooks，按 URL 查询串 instanceId O(1) 分发，
// 避免频繁创建/拆除钩子或在漏调 dispose() 时钩子链表线性堆叠退化。
function ensureSingletonHook() {
  if (globalThis[SINGLETON_HOOK_SYMBOL]) return globalThis[SINGLETON_HOOK_SYMBOL];
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const idFromSpecifier = readLoaderIdFromUrl(specifier);
      const instanceId = idFromSpecifier || readLoaderIdFromUrl(context.parentURL);
      if (!instanceId) return nextResolve(specifier, context);
      if (getDisposedIds().has(instanceId)) {
        throw new Error(`Harness ESM Loader (${instanceId}) 已释放，禁止继续解析或加载模块：${specifier}`);
      }
      const entry = getConfigRegistry().get(instanceId);
      if (!entry) return nextResolve(specifier, context);
      if (specifier.startsWith("node:") || (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("file:"))) {
        return nextResolve(specifier, context);
      }

      const { rootDir, isDefaultRoot, mockBucket } = entry;
      let targetFile;
      let extraParams = [];
      let hash = "";
      if (specifier.startsWith("file:")) {
        const parsed = new URL(specifier);
        extraParams = extractExtraQueryParams(parsed.searchParams);
        hash = parsed.hash;
        targetFile = resolveAssetPath(specifier, rootDir);
      } else if (specifier.startsWith("/")) {
        const { pathPart, search, hash: rawHash } = splitSpecifierSuffix(specifier);
        extraParams = extractExtraQueryParams(search);
        hash = rawHash;
        targetFile = resolveAssetPath(pathPart, rootDir);
      } else {
        const parentClean = new URL(context.parentURL);
        parentClean.search = "";
        parentClean.hash = "";
        const resolvedUrl = new URL(specifier, parentClean);
        extraParams = extractExtraQueryParams(resolvedUrl.searchParams);
        hash = resolvedUrl.hash;
        resolvedUrl.search = "";
        resolvedUrl.hash = "";
        targetFile = resolve(fileURLToPath(resolvedUrl));
      }

      const key = canonicalPathKey(targetFile);

      if (mockBucket.has(key)) {
        const taggedUrl = applyLoaderTag(pathToFileURL(targetFile), instanceId, extraParams, hash);
        return { url: taggedUrl.href, format: "module", shortCircuit: true };
      }
      if (isInsideRoot(targetFile, rootDir)) {
        // 全量资源（含 vendor/ 下的 mermaid / dompurify / marked / prosemirror）均按 ?harnessLoader=instanceId 严格隔离，
        // 避免第三方库的模块顶层状态或首评 window/navigator 快照跨测试污染；同时保留原 query 与 hash。
        if (isDefaultRoot) {
          const cached = staticResolveCache.get(key);
          if (cached) {
            const nextHref =
              extraParams.length === 0 && !hash
                ? `${cached.baseHref}?${LOADER_QUERY_KEY}=${instanceId}`
                : applyLoaderTag(cached.baseHref, instanceId, extraParams, hash).href;
            return { url: nextHref, format: cached.format, shortCircuit: true };
          }
        }
        const resolved = nextResolve(pathToFileURL(targetFile).href, context);
        const nextUrl = applyLoaderTag(resolved.url, instanceId, extraParams, hash);
        return { ...resolved, url: nextUrl.href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },

    load(url, context, nextLoad) {
      const instanceId = readLoaderIdFromUrl(url);
      if (!instanceId) return nextLoad(url, context);
      if (getDisposedIds().has(instanceId)) {
        throw new Error(`Harness ESM Loader (${instanceId}) 已释放，禁止继续解析或加载模块：${url}`);
      }
      const entry = getConfigRegistry().get(instanceId);
      if (!entry) return nextLoad(url, context);
      const { rootDir, isDefaultRoot, mockBucket } = entry;
      const targetFile = resolveAssetPath(url, rootDir);
      const key = canonicalPathKey(targetFile);
      if (mockBucket.has(key)) {
        return {
          format: "module",
          source: buildMockModuleSource(instanceId, key, mockBucket.get(key)),
          shortCircuit: true,
        };
      }
      if (isDefaultRoot && isInsideRoot(targetFile, rootDir)) {
        const cachedSource = staticSourceCache.get(key);
        if (cachedSource !== undefined) {
          return { format: "module", source: cachedSource, shortCircuit: true };
        }
        const loaded = nextLoad(url, context);
        if (loaded && loaded.format === "module" && loaded.source != null) {
          const sourceText = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
          staticSourceCache.set(key, sourceText);
          staticResolveCache.set(key, { baseHref: pathToFileURL(targetFile).href, format: "module" });
          return { ...loaded, source: sourceText };
        }
        return loaded;
      }
      return nextLoad(url, context);
    },
  });
  globalThis[SINGLETON_HOOK_SYMBOL] = hook;
  return hook;
}

function canonicalPathKey(filePath) {
  const resolved = resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(filePath, rootDir) {
  const rel = relative(canonicalPathKey(rootDir), canonicalPathKey(filePath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

// 兼容 "core/api.js"、"./core/api.js"、"/core/api.js"、"file://..." 及绝对路径，
// 并规避 Windows 下 path.isAbsolute("/core/api.js") === true 误指向盘符根目录的陷阱。
function resolveAssetPath(specifier, assetRoot) {
  const raw = String(specifier || "").trim();
  if (!raw) throw new Error("模块路径不能为空");
  if (raw.startsWith("file:")) {
    const u = new URL(raw);
    u.search = "";
    u.hash = "";
    return resolve(fileURLToPath(u));
  }
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("\\\\")) {
    return resolve(raw);
  }
  if (raw.startsWith("/")) {
    const asAbsolute = resolve(raw);
    if (isInsideRoot(asAbsolute, assetRoot)) return asAbsolute;
    return resolve(assetRoot, raw.replace(/^\/+/, ""));
  }
  return resolve(assetRoot, raw);
}

function readLoaderIdFromUrl(rawUrl) {
  if (!rawUrl || !rawUrl.startsWith("file:") || !rawUrl.includes(`${LOADER_QUERY_KEY}=`)) return null;
  try {
    return new URL(rawUrl).searchParams.get(LOADER_QUERY_KEY);
  } catch {
    return null;
  }
}

// 生成轻量 ESM 代理源码：直接从 Symbol 注册表按引用读取 Mock 对象，函数与带 getter 对象零序列化透传。
function buildMockModuleSource(instanceId, mockKey, mockValue) {
  const lines = [
    `const __reg = globalThis[Symbol.for("elves.harness.esmLoader.registry")];`,
    `const __bucket = __reg && __reg.get(${JSON.stringify(instanceId)});`,
    `if (!__bucket || !__bucket.has(${JSON.stringify(mockKey)})) {`,
    `  throw new Error(${JSON.stringify(`Harness ESM Loader Mock 已被清理或不存在：${mockKey}`)});`,
    `}`,
    `const __mock = __bucket.get(${JSON.stringify(mockKey)});`,
  ];

  const isObjectLike = mockValue !== null && (typeof mockValue === "object" || typeof mockValue === "function");
  const hasExplicitDefault = isObjectLike && Object.prototype.hasOwnProperty.call(mockValue, "default");

  if (isObjectLike) {
    const seen = new Set();
    const isArray = Array.isArray(mockValue);
    for (const key of Object.getOwnPropertyNames(mockValue)) {
      if (seen.has(key) || !IDENTIFIER_RE.test(key) || RESERVED_WORDS.has(key)) continue;
      if (typeof mockValue === "function" && FUNCTION_BUILTIN_PROPS.has(key)) continue;
      if (isArray && key === "length") continue;
      seen.add(key);
      lines.push(`export const ${key} = __mock[${JSON.stringify(key)}];`);
    }
  }

  lines.push(hasExplicitDefault ? `export default __mock["default"];` : `export default __mock;`);
  return `${lines.join("\n")}\n`;
}

// 并发 globalThis 按 key 层栈管理：支持任意非 LIFO 释放顺序（A 建 -> B 建 -> A 释 -> B 释）零污染恢复。
function installGlobals(instanceId, globals) {
  const installedKeys = [];
  if (!globals || typeof globals !== "object") return installedKeys;
  const stacks = getGlobalStacks();
  try {
    for (const [key, value] of Object.entries(globals)) {
      let stack = stacks.get(key);
      const createdStack = !stack;
      if (!stack) {
        const baseExisted = Object.prototype.hasOwnProperty.call(globalThis, key);
        const baseDescriptor = baseExisted ? Object.getOwnPropertyDescriptor(globalThis, key) : undefined;
        stack = { baseExisted, baseDescriptor, layers: [] };
        stacks.set(key, stack);
      }
      try {
        Object.defineProperty(globalThis, key, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } catch (defineError) {
        if (createdStack && stack.layers.length === 0) {
          stacks.delete(key);
        }
        throw defineError;
      }
      stack.layers.push({ instanceId, value });
      installedKeys.push(key);
    }
    return installedKeys;
  } catch (error) {
    restoreGlobals(instanceId, installedKeys);
    throw error;
  }
}

function restoreGlobals(instanceId, keys) {
  if (!Array.isArray(keys) || keys.length === 0) return;
  const stacks = getGlobalStacks();
  for (let i = keys.length - 1; i >= 0; i--) {
    const key = keys[i];
    const stack = stacks.get(key);
    if (!stack) continue;
    let layerIdx = -1;
    for (let j = stack.layers.length - 1; j >= 0; j--) {
      if (stack.layers[j].instanceId === instanceId) {
        layerIdx = j;
        break;
      }
    }
    if (layerIdx === -1) continue;
    const wasTop = layerIdx === stack.layers.length - 1;
    stack.layers.splice(layerIdx, 1);
    if (!wasTop) continue;
    if (stack.layers.length > 0) {
      const top = stack.layers[stack.layers.length - 1];
      Object.defineProperty(globalThis, key, {
        value: top.value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } else {
      stacks.delete(key);
      if (stack.baseExisted && stack.baseDescriptor) {
        Object.defineProperty(globalThis, key, stack.baseDescriptor);
      } else {
        delete globalThis[key];
      }
    }
  }
}

export function createHarnessModuleLoader({ mocks = {}, globals = {}, assetRoot = DEFAULT_ASSET_ROOT } = {}) {
  const rootDir = resolve(assetRoot);
  const instanceId = `hml-${++loaderSeq}-${randomBytes(4).toString("hex")}`;
  const mockBucket = new Map();

  for (const [key, mockValue] of Object.entries(mocks || {})) {
    const targetFile = resolveAssetPath(key, rootDir);
    mockBucket.set(canonicalPathKey(targetFile), mockValue);
  }

  const registry = getRegistry();
  const configs = getConfigRegistry();
  const disposedIds = getDisposedIds();
  registry.set(instanceId, mockBucket);
  configs.set(instanceId, {
    rootDir,
    isDefaultRoot: canonicalPathKey(rootDir) === DEFAULT_ASSET_ROOT_KEY,
    mockBucket,
  });

  let installedGlobalKeys = [];
  let disposed = false;

  try {
    installedGlobalKeys = installGlobals(instanceId, globals);
    ensureSingletonHook();
  } catch (error) {
    restoreGlobals(instanceId, installedGlobalKeys);
    mockBucket.clear();
    registry.delete(instanceId);
    configs.delete(instanceId);
    throw error;
  }

  return {
    instanceId,
    assetRoot: rootDir,
    async importModule(relPath) {
      if (disposed) {
        throw new Error(`Harness ESM Loader (${instanceId}) 已释放，不能再导入模块：${relPath}`);
      }
      const raw = String(relPath || "").trim();
      let targetFile;
      let extraParams = [];
      let hash = "";
      if (raw.startsWith("file:")) {
        const parsed = new URL(raw);
        extraParams = extractExtraQueryParams(parsed.searchParams);
        hash = parsed.hash;
        targetFile = resolveAssetPath(raw, rootDir);
      } else {
        const { pathPart, search, hash: rawHash } = splitSpecifierSuffix(raw);
        extraParams = extractExtraQueryParams(search);
        hash = rawHash;
        targetFile = resolveAssetPath(pathPart, rootDir);
      }
      const targetUrl = applyLoaderTag(pathToFileURL(targetFile), instanceId, extraParams, hash);
      return import(targetUrl.href);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      disposedIds.add(instanceId);
      restoreGlobals(instanceId, installedGlobalKeys);
      installedGlobalKeys = [];
      mockBucket.clear();
      registry.delete(instanceId);
      configs.delete(instanceId);
    },
  };
}

export async function withHarnessMocks(mocks, fn, options = {}) {
  const loader = createHarnessModuleLoader({ ...options, mocks });
  try {
    return await fn(loader);
  } finally {
    loader.dispose();
  }
}
