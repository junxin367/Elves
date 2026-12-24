import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { spawnHiddenSync } from "./hidden-process.mjs";

function detectHostTarget() {
  if (process.platform === "win32" && process.arch === "x64") return "windows-x64";
  if (process.platform === "darwin" && process.arch === "arm64") return "macos-arm64";
  if (process.platform === "darwin" && process.arch === "x64") return "macos-x64";
  return "windows-x64";
}

function canExecuteTargetOnHost(target) {
  return (
    (target === "windows-x64" && process.platform === "win32" && process.arch === "x64") ||
    (target === "macos-arm64" && process.platform === "darwin" && process.arch === "arm64") ||
    (target === "macos-x64" && process.platform === "darwin" && process.arch === "x64")
  );
}

const repositoryRoot = resolve(process.argv[2] || resolve(import.meta.dirname, ".."));
const mode = process.argv[3] || "--source-only";
const isInstalledOnly = mode === "--installed-only";
const target = isInstalledOnly ? process.argv[5] || detectHostTarget() : "windows-x64";
const sourceTools = resolve(repositoryRoot, "tools");
const manifestPath = isInstalledOnly ? join(resolve(process.argv[4] || "", "tools"), "tool-manifest.json") : join(sourceTools, "tool-manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

if (manifest.schemaVersion !== 1) {
  throw new Error(`不支持的工具清单版本: ${manifest.schemaVersion}`);
}

const allKnownTools = ["rg", "node_repl"];
const toolIds = isInstalledOnly ? allKnownTools.filter(toolId => Boolean(manifest.tools?.[toolId]?.targets?.[target])) : allKnownTools;

if (toolIds.length === 0) {
  throw new Error(`工具清单未声明目标平台 ${target} 的任何捆绑工具`);
}

const specs = Object.fromEntries(
  toolIds.map(toolId => {
    const definition = manifest.tools?.[toolId];
    const spec = definition?.targets?.[target];
    if (!spec?.path || isAbsolute(spec.path) || !/^[0-9a-f]{64}$/i.test(spec.sha256 || "")) {
      throw new Error(`${toolId} 工具清单缺少有效的 ${target} 路径或 SHA-256`);
    }
    return [toolId, { ...definition, ...spec }];
  }),
);

if (!isInstalledOnly) {
  for (const toolId of toolIds) {
    for (const license of specs[toolId].licenses || []) {
      const licensePath = resolveToolPath(sourceTools, license);
      if (!existsSync(licensePath)) {
        throw new Error(`${toolId} 工具许可证文件不存在: ${licensePath}`);
      }
    }
  }
}

function resolveToolPath(base, relativePath) {
  const basePath = resolve(base);
  const path = resolve(basePath, relativePath);
  const prefix = basePath.endsWith(sep) ? basePath : `${basePath}${sep}`;
  if (path !== basePath && !path.startsWith(prefix)) {
    throw new Error(`工具路径越界: ${relativePath}`);
  }
  return path;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function checkBinary(path, spec, label) {
  if (!existsSync(path) || !statSync(path).isFile()) {
    throw new Error(`${label}不存在: ${path}`);
  }
  if (process.platform !== "win32" && target.startsWith("macos-")) {
    const modeBits = statSync(path).mode;
    if ((modeBits & 0o111) === 0) {
      throw new Error(`${label}缺少可执行权限: ${path}`);
    }
  }
  const actual = sha256(path);
  if (actual.toLowerCase() !== spec.sha256.toLowerCase()) {
    throw new Error(`${label} SHA-256 不匹配: ${actual}`);
  }
}

function probeTool(toolId, path, spec, label) {
  if (!canExecuteTargetOnHost(target)) {
    return;
  }
  const args = toolId === "node_repl" ? ["--help"] : ["--version"];
  const expected = toolId === "node_repl" ? "node_repl MCP stdio server" : spec.version;
  const probe = spawnHiddenSync(path, args, {
    encoding: "utf8",
  });
  const output = `${probe.stdout || ""}\n${probe.stderr || ""}`;
  if (probe.error || probe.status !== 0 || !output.includes(expected)) {
    throw new Error(`${label}版本探测失败，期望 ${expected}`);
  }
}

if (!isInstalledOnly) {
  for (const toolId of toolIds) {
    const spec = specs[toolId];
    const path = resolveToolPath(sourceTools, spec.path);
    checkBinary(path, spec, `源码 ${toolId}`);
    probeTool(toolId, path, spec, `源码 ${toolId}`);
  }
}

if (mode === "--embedded") {
  const executable = resolve(process.argv[4] || "");
  const bytes = readFileSync(executable);
  for (const toolId of toolIds) {
    const path = resolveToolPath(sourceTools, specs[toolId].path);
    if (!bytes.includes(readFileSync(path))) throw new Error(`客户端没有内嵌已校验的 ${toolId}`);
    for (const license of specs[toolId].licenses || [])
      if (!bytes.includes(readFileSync(resolveToolPath(sourceTools, license)))) throw new Error(`客户端没有内嵌 ${toolId} 的许可证`);
  }
  console.log(`客户端内嵌工具核对通过：${toolIds.join(", ")}，完整工具字节和许可证均一致`);
} else if (isInstalledOnly) {
  const installedTools = resolve(process.argv[4] || "", "tools");
  for (const toolId of toolIds) {
    const spec = specs[toolId];
    const installedPath = resolveToolPath(installedTools, spec.path);
    checkBinary(installedPath, spec, `打包目录 ${toolId} (${target})`);
    probeTool(toolId, installedPath, spec, `打包目录 ${toolId} (${target})`);
  }
  console.log(`打包工具运行时核对通过 (${target})：${toolIds.join(", ")}，SHA-256 与权限已核对`);
} else if (mode !== "--source-only") {
  const installedTools = resolve(mode, "tools");
  for (const toolId of toolIds) {
    const spec = specs[toolId];
    const installedPath = resolveToolPath(installedTools, spec.path);
    checkBinary(installedPath, spec, `安装输入 ${toolId}`);
    probeTool(toolId, installedPath, spec, `安装输入 ${toolId}`);
  }
  console.log(`工具运行时核对通过：${toolIds.join(", ")}，源码和安装输入 SHA-256 一致`);
} else {
  console.log(`工具源码核对通过：${toolIds.join(", ")}，SHA-256 已核对`);
}
