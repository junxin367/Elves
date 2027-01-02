import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { assertWorkspaceStoreInvariants, findConditionalStoreHooksInBuiltChunk } from "../../../scripts/check-workspace-store-invariants.mjs";

const root = resolve(import.meta.dirname, "..");
const repoRoot = resolve(root, "../..");
const uiPackageDir = resolve(repoRoot, "packages/elves-ui");
const output = resolve(repoRoot, "assets/harness/app");
const cacheFile = join(repoRoot, "node_modules/.cache/elves/workspace-build.json");
const excluded = new Set(["node_modules", ".git"]);

const MAX_SINGLE_FILE_BYTES = 4 * 1024 * 1024;
// 用户要求（2027-01-02）：将 assets/harness/app 构建产物总体积上限由 8 MiB 调整为 16 MiB（16,777,216 B），
// 为按需分包与平滑重构预留空间（仍远低于桌面 resource_cache.rs 与 Android ResourceManifest.java 的整站 32 MiB 协议硬上限）；
// 首屏入口静态闭包继续由 scripts/check-harness-assets.mjs 的 WORKSPACE_ISLANDS_STATIC_CLOSURE_MAX_BYTES（1.25 MiB）独立锁死。
// 修改此值时须同步核对本文件超限报错文案与 scripts/check-harness-assets.mjs 的 WORKSPACE_APP_TOTAL_BYTES_BUDGET（预留 192 KiB 余量）。
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const REQUIRED_ENTRY_EXPORTS = [
  "mountIsland",
  "registerIsland",
  "getRegisteredIslandIds",
  "workspaceStores",
];

// Vite 构建默认按 production 打包；提前归一，避免缓存指纹在构建前后漂移。
if (!process.env.NODE_ENV) process.env.NODE_ENV = "production";

async function readOptional(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function listFiles(directory, ignore = new Set()) {
  const files = [];
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (ignore.has(entry.name)) continue;
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) await walk(fullPath);
      else if (entry.isFile()) files.push(fullPath);
    }
  }
  try {
    await walk(directory);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  return files.sort();
}

async function fingerprint(directory, ignore = new Set()) {
  const files = await listFiles(directory, ignore);
  if (files === null) return null;
  const digest = createHash("sha256");
  for (const file of files) {
    const content = await readOptional(file);
    if (content === null) return null;
    const rel = relative(directory, file).replaceAll("\\", "/");
    digest.update(JSON.stringify([rel, createHash("sha256").update(content).digest("hex")]));
  }
  return digest.digest("hex");
}

async function inputFingerprint() {
  const installedLock =
    (await readOptional(join(repoRoot, "node_modules/.package-lock.json"))) ||
    (await readOptional(join(root, "node_modules/.package-lock.json")));
  const environment = Object.entries(process.env)
    .filter(([key]) => key === "NODE_ENV" || (key.startsWith("VITE_") && key !== "VITE_USER_NODE_ENV"))
    .sort(([left], [right]) => left.localeCompare(right));
  return createHash("sha256")
    .update(JSON.stringify([1, process.version, process.platform, process.arch, environment]))
    .update((await fingerprint(root, excluded)) || "missing-workspace")
    .update((await fingerprint(uiPackageDir, excluded)) || "missing-elves-ui")
    .update(installedLock || "missing-installed-lock")
    .digest("hex");
}

function assertNoUnsafeEvalAst(program, relPath) {
  const stack = [program];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "eval") {
      throw new Error(`产物校验失败：${relPath} 包含直接 eval() 调用，违反 CSP script-src 'self' 约束。`);
    }
    if (node.type === "NewExpression" && node.callee?.type === "Identifier" && node.callee.name === "Function") {
      throw new Error(`产物校验失败：${relPath} 包含 new Function() 调用，违反 CSP script-src 'self' 约束。`);
    }
    for (const value of Object.values(node)) {
      if (!value || typeof value !== "object") continue;
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
          const item = value[i];
          if (item && typeof item === "object" && typeof item.type === "string") {
            stack.push(item);
          }
        }
      } else if (typeof value.type === "string") {
        stack.push(value);
      }
    }
  }
}

function verifyJsModuleArtifact(code, relPath, isEntry) {
  const parsed = parseSync(relPath, code, { sourceType: "module" });
  if (parsed.errors.length > 0) {
    throw new Error(`产物校验失败：${relPath} 语法解析异常：${parsed.errors[0].message}`);
  }

  for (const imp of parsed.module.staticImports) {
    const specifier = imp.moduleRequest?.value || "";
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
      throw new Error(`产物校验失败：${relPath} 包含非相对路径模块引用 "${specifier}"，违反 /app/ 离线同源契约。`);
    }
  }

  const exportedNames = new Set();
  for (const exp of parsed.module.staticExports) {
    for (const entry of exp.entries) {
      if (entry.moduleRequest?.value) {
        const specifier = entry.moduleRequest.value;
        if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
          throw new Error(`产物校验失败：${relPath} 包含非相对路径 re-export "${specifier}"。`);
        }
      }
      if (entry.exportName?.name) {
        exportedNames.add(entry.exportName.name);
      }
    }
  }

  if (isEntry) {
    for (const symbol of REQUIRED_ENTRY_EXPORTS) {
      if (!exportedNames.has(symbol)) {
        throw new Error(`产物校验失败：${relPath} 缺少必需 ESM 导出符号 "${symbol}"。`);
      }
    }
  }

  if (/\bprocess\.env\.NODE_ENV\b/.test(code)) {
    throw new Error(`产物校验失败：${relPath} 残留未替换的 process.env.NODE_ENV。`);
  }

  assertNoUnsafeEvalAst(parsed.program, relPath);

  // 防止 React Compiler 1.0 将非 use* 成员表达式 Store Hook 编译进条件缓存分支导致生产 React #310 白屏
  const conditionalHookErrors = findConditionalStoreHooksInBuiltChunk(code, relPath);
  if (conditionalHookErrors.length > 0) {
    throw new Error(`产物校验失败：\n${conditionalHookErrors.join("\n")}`);
  }
}

async function verifyBuildArtifacts() {
  const entryJsPath = join(output, "workspace-islands.js");
  const entryCssPath = join(output, "workspace-islands.css");
  const manifestPath = join(output, "manifest.json");

  const [entryJs, entryCss, manifestRaw] = await Promise.all([readOptional(entryJsPath), readOptional(entryCssPath), readOptional(manifestPath)]);

  if (!entryJs || entryJs.byteLength === 0) {
    throw new Error("产物校验失败：缺少非空的 assets/harness/app/workspace-islands.js。");
  }
  if (!entryCss || entryCss.byteLength === 0) {
    throw new Error("产物校验失败：缺少非空的 assets/harness/app/workspace-islands.css。");
  }
  if (manifestRaw !== null) {
    throw new Error("产物校验失败：assets/harness/app/manifest.json 不得留存在运行时静态资源目录中（请在 vite.config.ts 保持 manifest: false）。");
  }

  const files = (await listFiles(output)) || [];
  let totalBytes = 0;

  for (const file of files) {
    const relPath = relative(output, file).replaceAll("\\", "/");
    const info = await stat(file);
    totalBytes += info.size;
    if (info.size > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`产物校验失败：${relPath} 体积 ${info.size} 字节超出单文件上限（4 MiB）。`);
    }
    if (relPath.endsWith(".js") || relPath.endsWith(".mjs")) {
      const text = await readFile(file, "utf8");
      verifyJsModuleArtifact(text, relPath, relPath === "workspace-islands.js");
    } else if (relPath.endsWith(".html")) {
      const html = await readFile(file, "utf8");
      if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html) || /<style\b/i.test(html)) {
        throw new Error(`产物校验失败：${relPath} 包含内联 <script> 或 <style>，违反 CSP 约束。`);
      }
    }
  }

  if (totalBytes > MAX_TOTAL_BYTES) {
    throw new Error(`产物校验失败：assets/harness/app 总体积 ${totalBytes} 字节超出上限（16 MiB）。`);
  }

  return {
    fileCount: files.length,
    totalBytes,
    entryJsBytes: entryJs.byteLength,
    entryCssBytes: entryCss.byteLength,
  };
}

if (process.argv.slice(2).some(argument => argument !== "--force")) {
  throw new Error("仅支持 --force；自定义 Vite 参数请使用 npm run vite:build。");
}

// 每次构建先校验工作区 Store Hook 写法与 stores/* 模块无循环依赖（耗时 <200ms，命中缓存前同样拦截）
assertWorkspaceStoreInvariants(repoRoot);

const force = process.argv.includes("--force");
const input = await inputFingerprint();
let previous = null;
try {
  previous = JSON.parse((await readOptional(cacheFile))?.toString("utf8") || "null");
} catch (error) {
  if (!(error instanceof SyntaxError)) throw error;
}

if (
  !force &&
  previous?.input === input &&
  (await readOptional(join(output, "workspace-islands.js"))) !== null &&
  (await readOptional(join(output, "workspace-islands.css"))) !== null &&
  previous.output === (await fingerprint(output))
) {
  console.log("[CACHE] Elves 工作区前端源码、依赖及产物一致，复用已有构建。");
} else {
  const { build } = await import("vite");
  await build({ root });
  const summary = await verifyBuildArtifacts();
  console.log(
    `[VERIFY] 产物校验通过：${summary.fileCount} 个文件，总计 ${(summary.totalBytes / 1024).toFixed(1)} KiB（JS ${(summary.entryJsBytes / 1024).toFixed(1)} KiB / CSS ${(summary.entryCssBytes / 1024).toFixed(1)} KiB）。`,
  );

  if (input === (await inputFingerprint())) {
    const content = JSON.stringify({ input, output: await fingerprint(output) }) + "\n";
    await mkdir(dirname(cacheFile), { recursive: true });
    const temporary = `${cacheFile}.${process.pid}.tmp`;
    await writeFile(temporary, content);
    await rename(temporary, cacheFile);
  } else {
    console.warn("[INFO] 构建期间源码发生变化，下次将重新构建 Elves 工作区前端。");
  }
}
