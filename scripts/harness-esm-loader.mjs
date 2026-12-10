// Harness 原生 ESM 测试加载器（基于 Node 22 同步 module.registerHooks，零实验标志、零源码切片）：
// 为 assets/harness/** 提供按测试实例完全隔离的模块图与边界依赖 Mock，
// 替代历史上基于字符串切片 + node:vm 的 scripts/harness-source.mjs。

import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_ASSET_ROOT = resolve(import.meta.dirname, "../assets/harness");
const REGISTRY_SYMBOL = Symbol.for("elves.harness.esmLoader.registry");
const LOADER_QUERY_KEY = "harnessLoader";

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_WORDS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "function",
  "if", "implements", "import", "in", "instanceof", "interface", "let", "new", "null",
  "package", "private", "protected", "public", "return", "static", "super", "switch", "this",
  "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
]);
const FUNCTION_BUILTIN_PROPS = new Set(["length", "name", "prototype", "arguments", "caller"]);

let loaderSeq = 0;

function getRegistry() {
  if (!(globalThis[REGISTRY_SYMBOL] instanceof Map)) {
    globalThis[REGISTRY_SYMBOL] = new Map();
  }
  return globalThis[REGISTRY_SYMBOL];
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
  if (!rawUrl || !rawUrl.startsWith("file:")) return null;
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

function installGlobals(globals) {
  const backups = [];
  if (!globals || typeof globals !== "object") return backups;
  try {
    for (const [key, value] of Object.entries(globals)) {
      const existed = Object.prototype.hasOwnProperty.call(globalThis, key);
      const descriptor = existed ? Object.getOwnPropertyDescriptor(globalThis, key) : undefined;
      backups.push({ key, existed, descriptor });
      Object.defineProperty(globalThis, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return backups;
  } catch (error) {
    restoreGlobals(backups);
    throw error;
  }
}

function restoreGlobals(backups) {
  for (let i = backups.length - 1; i >= 0; i--) {
    const { key, existed, descriptor } = backups[i];
    if (existed && descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      delete globalThis[key];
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
  registry.set(instanceId, mockBucket);

  let globalBackups = [];
  let hook = null;
  let disposed = false;

  try {
    globalBackups = installGlobals(globals);
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        const ownSpecifier = readLoaderIdFromUrl(specifier) === instanceId;
        const ownParent = readLoaderIdFromUrl(context.parentURL) === instanceId;
        if (!ownSpecifier && !ownParent) return nextResolve(specifier, context);
        if (specifier.startsWith("node:") || (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("file:"))) {
          return nextResolve(specifier, context);
        }

        let targetFile;
        if (specifier.startsWith("file:")) {
          targetFile = resolveAssetPath(specifier, rootDir);
        } else if (specifier.startsWith("/")) {
          targetFile = resolveAssetPath(specifier, rootDir);
        } else {
          const parentClean = new URL(context.parentURL);
          parentClean.search = "";
          parentClean.hash = "";
          const resolvedUrl = new URL(specifier, parentClean);
          resolvedUrl.search = "";
          resolvedUrl.hash = "";
          targetFile = resolve(fileURLToPath(resolvedUrl));
        }

        const key = canonicalPathKey(targetFile);
        const taggedUrl = pathToFileURL(targetFile);
        taggedUrl.searchParams.set(LOADER_QUERY_KEY, instanceId);

        if (mockBucket.has(key)) {
          return { url: taggedUrl.href, format: "module", shortCircuit: true };
        }
        if (isInsideRoot(targetFile, rootDir)) {
          // 走原生 nextResolve 校验目标文件真实存在与格式，再统一附加实例查询串实现完整依赖图隔离。
          const resolved = nextResolve(pathToFileURL(targetFile).href, context);
          const nextUrl = new URL(resolved.url);
          nextUrl.searchParams.set(LOADER_QUERY_KEY, instanceId);
          return { ...resolved, url: nextUrl.href, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },

      load(url, context, nextLoad) {
        if (readLoaderIdFromUrl(url) !== instanceId) return nextLoad(url, context);
        const key = canonicalPathKey(resolveAssetPath(url, rootDir));
        if (!mockBucket.has(key)) return nextLoad(url, context);
        return {
          format: "module",
          source: buildMockModuleSource(instanceId, key, mockBucket.get(key)),
          shortCircuit: true,
        };
      },
    });
  } catch (error) {
    if (hook) hook.deregister();
    restoreGlobals(globalBackups);
    registry.delete(instanceId);
    throw error;
  }

  return {
    instanceId,
    assetRoot: rootDir,
    async importModule(relPath) {
      if (disposed) {
        throw new Error(`Harness ESM Loader (${instanceId}) 已释放，不能再导入模块：${relPath}`);
      }
      const targetFile = resolveAssetPath(relPath, rootDir);
      const targetUrl = pathToFileURL(targetFile);
      targetUrl.searchParams.set(LOADER_QUERY_KEY, instanceId);
      return import(targetUrl.href);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (hook) {
        hook.deregister();
        hook = null;
      }
      restoreGlobals(globalBackups);
      globalBackups = [];
      registry.delete(instanceId);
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
