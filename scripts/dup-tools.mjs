#!/usr/bin/env node
/**
 * 同职责重复盘点工具链入口（ARCH-R32）。
 *
 * 用户要求（2026-12-13）：用现成工具盘点“多个后端各写一套同职责逻辑、前端没抽成组件”的重复实现，
 * 仓库只放配置与最少的粘合代码。本脚本是仅有的粘合代码，职责限于四件事，不含任何相似度、聚类或检测算法：
 * 1. install：按固定版本与 SHA-256 下载 llama.cpp、向量模型、code-maat，并按哈希锁安装 slopo；
 * 2. server：启动、停止、查询本机向量服务（只监听 127.0.0.1，低优先级，无窗口）；
 * 3. slopo：带上仓库配置与环境变量运行 slopo，需要向量时自动启动并在结束后停止服务；
 * 4. cochange：用 code-maat 统计共同修改比例，列出生产代码里经常一起修改的文件对，用来排合并顺序。
 *
 * 约束：所有子进程经 scripts/hidden-process.mjs 无窗口启动；代码与向量请求只发往本机，禁止改用 Jina、Voyage 等外部接口；
 * 只在 Windows 宿主机运行（WSL 中也使用 Windows 版 Node，见 AGENTS.md）。完整用法见 docs/agent-rules/duplicate-code.md。
 */

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { spawnHidden, spawnHiddenSync } from "./hidden-process.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

export const SLOPO_CONFIG_REL_PATH = "scripts/dup-tools/slopo.conf.yaml";
export const SLOPO_LOCK_REL_PATH = "scripts/dup-tools/slopo-requirements.txt";
export const EMBEDDING_PORT = 18081;

// 固定版本与摘要。升级任一项都要重新核对来源摘要、更新本表与 docs/agent-rules/duplicate-code.md，并重跑 dup-tools.test.mjs。
// slopo 自身与全部传递依赖的版本和哈希写在 SLOPO_LOCK_REL_PATH（uv pip compile --generate-hashes 生成）。
export const PINNED = Object.freeze({
  slopo: Object.freeze({ version: "0.9.1" }),
  llama: Object.freeze({
    version: "b13171",
    fileName: "llama-b13171-bin-win-cpu-x64.zip",
    url: "https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-win-cpu-x64.zip",
    // 来源：GitHub 发布页资产摘要。
    sha256: "5d91f747a77f5418ba825ec7f6b7a51c31fdbada720a51ad6ba3c3982525fbef",
    size: 25741203,
  }),
  model: Object.freeze({
    fileName: "jina-embeddings-v2-base-code-q8_0.gguf",
    // 固定到模型仓库的提交号（apache-2.0），而不是会移动的 main。
    url: "https://huggingface.co/ggml-org/jina-embeddings-v2-base-code-Q8_0-GGUF/resolve/05e79e9a6c8b99491e92ebb28d753268f8601e3c/jina-embeddings-v2-base-code-q8_0.gguf",
    // 来源：Hugging Face LFS 对象 ID，与首次下载实测一致。
    sha256: "3bd1722f09350209aa3ada93df55882666c58194bfbbbe81c30545d731cb4e7a",
    size: 172869280,
  }),
  maat: Object.freeze({
    version: "1.0.4",
    fileName: "code-maat-1.0.4-standalone.jar",
    url: "https://github.com/adamtornhill/code-maat/releases/download/v1.0.4/code-maat-1.0.4-standalone.jar",
    // 上游未发布摘要，取 2026-12-13 首次下载的实测值；大小与 GitHub 资产元数据一致。
    sha256: "4287ae2034901844450f769547bc4497a0da1a6d1c7fa6fadc858705e6743b5f",
    size: 39375799,
  }),
});

const USAGE = `用法：node scripts/dup-tools.mjs <命令>
  install [slopo|server|maat ...]                     下载并校验固定版本的工具（默认全部）
  status                                              显示各工具安装情况与向量服务状态
  server start|stop|status [--threads N]              本机向量服务（127.0.0.1:${EMBEDDING_PORT}）
  slopo [--threads N] [--keep-server] [--config 文件] <slopo 命令与参数>
                                                      例：slopo index / slopo embed / slopo analyze / slopo agent-review
  cochange [--since YYYY-MM-DD] [--top N] [--min-coupling P] [--cross-backend]
                                                      code-maat 共同修改排行（只列生产代码 .rs/.js）`;

export function toolsDir(repoRoot = REPO_ROOT, env = process.env) {
  return env.ELVES_DEV_TOOLS_DIR ? resolve(env.ELVES_DEV_TOOLS_DIR) : join(resolve(repoRoot), ".dev-tools");
}

export function toolPaths(repoRoot = REPO_ROOT, env = process.env) {
  const root = toolsDir(repoRoot, env);
  const llamaDir = join(root, "llama.cpp", PINNED.llama.version);
  return {
    root,
    downloadsDir: join(root, "downloads"),
    venvDir: join(root, "venv"),
    venvPython: join(root, "venv", "Scripts", "python.exe"),
    slopoExe: join(root, "venv", "Scripts", "slopo.exe"),
    llamaDir,
    llamaServerExe: join(llamaDir, "llama-server.exe"),
    modelFile: join(root, "models", PINNED.model.fileName),
    maatJar: join(root, "code-maat", PINNED.maat.fileName),
    serverDir: join(root, "server"),
    serverPidFile: join(root, "server", "llama-server.pid"),
    serverLogFile: join(root, "server", "llama-server.log"),
    uvCacheDir: join(root, "uv-cache"),
    pipCacheDir: join(root, "pip-cache"),
    // slopo.conf.yaml 里的索引库与日志固定写在仓库根的 .dev-tools/slopo（相对路径，以仓库根为工作目录）。
    slopoStateDir: join(resolve(repoRoot), ".dev-tools", "slopo"),
  };
}

export function buildLlamaServerArgs({ modelFile, threads, port = EMBEDDING_PORT }) {
  // 单槽 8192 词元：slopo 会跳过超过约 1 万字符的单元，单元不会超出上下文。只监听回环地址。
  return [
    "-m",
    modelFile,
    "--embeddings",
    "--pooling",
    "mean",
    "-c",
    "8192",
    "-b",
    "8192",
    "-ub",
    "8192",
    "--parallel",
    "1",
    "-t",
    String(threads),
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--no-webui",
  ];
}

/** 默认最多占 8 个线程，给同机其他会话的测试留出 CPU；要全速盘点时用 --threads 调大。 */
export function defaultThreads() {
  return Math.max(1, Math.min(8, os.availableParallelism()));
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * 校验 slopo 配置只会把代码发给本机向量服务。
 * LiteLLM 的 `openai/` 前缀配合 api_base 才会走自定义地址；其他前缀（jina_ai/、voyage/ 等）会直接访问外部接口。
 */
export function assertLocalEmbeddingConfig(configText, label = "slopo 配置") {
  const model = /^embedding_model:\s*(\S+)\s*$/m.exec(configText)?.[1];
  if (!model || !model.startsWith("openai/")) {
    throw new Error(`${label}：embedding_model 必须以 openai/ 开头并配合本机 api_base，当前为 ${model ?? "未设置"}`);
  }
  const apiBase = /^\s+api_base:\s*(\S+)\s*$/m.exec(configText)?.[1];
  if (!apiBase) {
    throw new Error(`${label}：缺少 embedding_params.api_base，必须指向本机向量服务`);
  }
  let host;
  try {
    host = new URL(apiBase).hostname;
  } catch {
    throw new Error(`${label}：api_base 不是有效地址：${apiBase}`);
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`${label}：api_base 必须是本机回环地址，当前主机为 ${host}；代码不得发往外部接口`);
  }
}

/** slopo 与 LiteLLM 的环境：禁止联网拉模型价格表，强制 UTF-8，回环地址不走系统代理（避免把代码交给代理）。 */
export function slopoEnv(baseEnv = process.env) {
  return {
    ...baseEnv,
    LITELLM_LOCAL_MODEL_COST_MAP: "True",
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
  };
}

const EMBEDDING_COMMANDS = new Set(["embed", "agent-review", "agent-analyze"]);

export function needsEmbeddingServer(slopoArgs) {
  return EMBEDDING_COMMANDS.has(slopoArgs[0]);
}

function takeValue(args, index, flag) {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} 需要一个参数值`);
  }
  return value;
}

function parsePositiveInt(text, flag) {
  const value = Number(text);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${flag} 必须是正整数，当前为 ${text}`);
  }
  return value;
}

export function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (command === "install") {
    const targets = rest.length > 0 ? rest : ["slopo", "server", "maat"];
    for (const target of targets) {
      if (!["slopo", "server", "maat"].includes(target)) {
        throw new Error(`install 不支持 ${target}，可选 slopo、server、maat`);
      }
    }
    return { command, targets };
  }
  if (command === "status") {
    return { command };
  }
  if (command === "server") {
    const [action, ...options] = rest;
    if (!["start", "stop", "status"].includes(action)) {
      throw new Error("server 需要 start、stop 或 status");
    }
    const parsed = { command, action, threads: defaultThreads() };
    for (let i = 0; i < options.length; i++) {
      if (options[i] !== "--threads") throw new Error(`server 不支持参数 ${options[i]}`);
      parsed.threads = parsePositiveInt(takeValue(options, i, "--threads"), "--threads");
      i++;
    }
    return parsed;
  }
  if (command === "slopo") {
    const parsed = { command, threads: defaultThreads(), keepServer: false, config: SLOPO_CONFIG_REL_PATH, slopoArgs: [] };
    let i = 0;
    for (; i < rest.length && rest[i].startsWith("--"); i++) {
      if (rest[i] === "--keep-server") parsed.keepServer = true;
      else if (rest[i] === "--threads") parsed.threads = parsePositiveInt(takeValue(rest, i++, "--threads"), "--threads");
      else if (rest[i] === "--config") parsed.config = takeValue(rest, i++, "--config");
      else break;
    }
    parsed.slopoArgs = rest.slice(i);
    if (parsed.slopoArgs.length === 0) {
      throw new Error("slopo 后面需要跟 slopo 的命令，例如 index、embed、analyze、review、agent-review");
    }
    return parsed;
  }
  if (command === "cochange") {
    const parsed = { command, since: null, top: 30, minCoupling: 30, crossBackend: false };
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--cross-backend") parsed.crossBackend = true;
      else if (rest[i] === "--since") parsed.since = takeValue(rest, i++, "--since");
      else if (rest[i] === "--top") parsed.top = parsePositiveInt(takeValue(rest, i++, "--top"), "--top");
      else if (rest[i] === "--min-coupling") parsed.minCoupling = parsePositiveInt(takeValue(rest, i++, "--min-coupling"), "--min-coupling");
      else throw new Error(`cochange 不支持参数 ${rest[i]}`);
    }
    if (parsed.since && !/^\d{4}-\d{2}-\d{2}$/.test(parsed.since)) {
      throw new Error("--since 需要 YYYY-MM-DD 格式");
    }
    return parsed;
  }
  throw new Error(command ? `未知命令 ${command}\n${USAGE}` : USAGE);
}

// ---------------------------------------------------------------------------
// 共同修改排行（code-maat）
// ---------------------------------------------------------------------------

export function buildGitLogArgs(since) {
  // 作者固定写成 x：共同修改统计用不到作者，也就不把人名带进临时文件。
  return [
    "--no-pager",
    "-c",
    "core.quotepath=false",
    "log",
    "--numstat",
    "--date=short",
    "--pretty=format:--%h--%ad--x",
    "--no-renames",
    ...(since ? [`--after=${since}`] : []),
    "HEAD",
  ];
}

/** 解析 code-maat coupling 的 CSV：entity,coupled,degree,average-revs。 */
export function parseCouplingCsv(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/).slice(1)) {
    const parts = line.split(",");
    if (parts.length < 4) continue;
    const degree = Number(parts[parts.length - 2]);
    const averageRevs = Number(parts[parts.length - 1]);
    if (!Number.isFinite(degree) || !Number.isFinite(averageRevs)) continue;
    rows.push({ entity: parts[0], coupled: parts[1], degree, averageRevs });
  }
  return rows;
}

const NON_PRODUCTION_PATTERNS = [
  /(^|\/)tests?\//,
  /(^|\/)tests\.rs$/,
  /_tests?\.rs$/,
  /\.(test|case)\.m?js$/,
  /(^|\/)fixtures\//,
  /^scripts\//,
  /^docs?\//,
  /^assets\/harness\/(vendor|management)\//,
  /^apps\/elves-android\//,
];

/** 生产源码：只看 slopo 扫描的 .rs 与 .js，排除测试、夹具、脚本、文档与生成资源。 */
export function isProductionSourcePath(path) {
  return /\.(rs|js)$/.test(path) && !NON_PRODUCTION_PATTERNS.some(pattern => pattern.test(path));
}

const BACKEND_FAMILY = /(claude|antigravity|codex)/;

export function backendFamily(path) {
  return BACKEND_FAMILY.exec(path.toLowerCase())?.[1] ?? null;
}

/** 只保留两端都存在于 HEAD 的生产文件对；crossBackendOnly 时再限定两端分属不同后端。 */
export function selectCochangePairs(rows, trackedFiles, { crossBackendOnly = false, top = 30 } = {}) {
  const tracked = new Set(trackedFiles);
  const seen = new Set();
  const selected = [];
  for (const row of rows) {
    const { entity, coupled } = row;
    if (!tracked.has(entity) || !tracked.has(coupled)) continue;
    if (!isProductionSourcePath(entity) || !isProductionSourcePath(coupled)) continue;
    const key = [entity, coupled].sort().join("\n");
    if (seen.has(key)) continue;
    seen.add(key);
    const leftFamily = backendFamily(entity);
    const rightFamily = backendFamily(coupled);
    const crossBackend = Boolean(leftFamily && rightFamily && leftFamily !== rightFamily);
    if (crossBackendOnly && !crossBackend) continue;
    selected.push({ ...row, crossBackend });
  }
  selected.sort((a, b) => b.degree - a.degree || b.averageRevs - a.averageRevs || a.entity.localeCompare(b.entity));
  return selected.slice(0, top);
}

// ---------------------------------------------------------------------------
// 下载与校验
// ---------------------------------------------------------------------------

export async function sha256OfFile(path) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

/** 下载到 .part 临时文件，大小与 SHA-256 都核对通过才改名；已存在且摘要一致时直接跳过。 */
export async function downloadVerified({ url, dest, sha256, size }, { fetchImpl = fetch, log = () => {} } = {}) {
  if (existsSync(dest) && (await sha256OfFile(dest)) === sha256) {
    log(`已存在且校验通过：${dest}`);
    return;
  }
  mkdirSync(dirname(dest), { recursive: true });
  const partFile = `${dest}.part`;
  log(`下载 ${url}`);
  const response = await fetchImpl(url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(`下载失败（HTTP ${response.status}）：${url}\n网络受限时可手动下载到 ${dest}，文件的 SHA-256 必须为 ${sha256}`);
  }
  const hash = createHash("sha256");
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(partFile));
  const actual = hash.digest("hex");
  if (actual !== sha256 || (size && bytes !== size)) {
    rmSync(partFile, { force: true });
    throw new Error(`校验失败：${url}\n  期望 sha256=${sha256} 大小=${size}\n  实际 sha256=${actual} 大小=${bytes}`);
  }
  renameSync(partFile, dest);
  log(`校验通过：${dest}`);
}

// ---------------------------------------------------------------------------
// 安装
// ---------------------------------------------------------------------------

function runChecked(file, args, options = {}) {
  const result = spawnHiddenSync(file, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...options });
  if (result.error) throw new Error(`无法启动 ${file}：${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(
      `${file} ${args.slice(0, 3).join(" ")} 失败（exit=${result.status}）：${String(result.stderr || result.stdout)
        .trim()
        .slice(0, 600)}`,
    );
  }
  return result;
}

function commandWorks(file, args) {
  const result = spawnHiddenSync(file, args, { encoding: "utf8" });
  return !result.error && result.status === 0;
}

function assertWindowsHost() {
  if (process.platform !== "win32") {
    throw new Error("dup-tools 只支持在 Windows 宿主机运行；WSL 中请使用 Windows 版 Node（见 AGENTS.md「WSL 中的工具调用」）");
  }
}

async function installServer(paths, log) {
  await downloadVerified(
    { url: PINNED.llama.url, dest: join(paths.downloadsDir, PINNED.llama.fileName), sha256: PINNED.llama.sha256, size: PINNED.llama.size },
    { log },
  );
  if (!existsSync(paths.llamaServerExe)) {
    mkdirSync(paths.llamaDir, { recursive: true });
    const tar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    runChecked(tar, ["-xf", join(paths.downloadsDir, PINNED.llama.fileName), "-C", paths.llamaDir]);
    log(`已解压 llama.cpp ${PINNED.llama.version} 到 ${paths.llamaDir}`);
  }
  await downloadVerified({ url: PINNED.model.url, dest: paths.modelFile, sha256: PINNED.model.sha256, size: PINNED.model.size }, { log });
}

async function installMaat(paths, log) {
  await downloadVerified({ url: PINNED.maat.url, dest: paths.maatJar, sha256: PINNED.maat.sha256, size: PINNED.maat.size }, { log });
}

function installSlopo(paths, repoRoot, log) {
  const lockFile = join(repoRoot, SLOPO_LOCK_REL_PATH);
  const env = { ...process.env, UV_CACHE_DIR: paths.uvCacheDir, UV_PYTHON_DOWNLOADS: "never", UV_NO_PROGRESS: "1", PIP_CACHE_DIR: paths.pipCacheDir };
  const useUv = commandWorks("uv", ["--version"]);
  // slopo 0.9.1 要求 Python >=3.12,<3.15；不让 uv 自动下载解释器，避免在用户目录外多出一份 Python。
  if (!existsSync(paths.venvPython)) {
    mkdirSync(paths.root, { recursive: true });
    if (useUv) runChecked("uv", ["venv", paths.venvDir, "--python", ">=3.12,<3.15"], { env });
    else runChecked("python", ["-m", "venv", paths.venvDir], { env });
  }
  // --require-hashes：只安装锁文件里哈希一致的版本，传递依赖被替换或投毒时会直接失败。
  if (useUv) runChecked("uv", ["pip", "install", "--python", paths.venvPython, "--require-hashes", "-r", lockFile], { env });
  else runChecked(paths.venvPython, ["-m", "pip", "install", "--require-hashes", "-r", lockFile], { env });
  const version = runChecked(paths.slopoExe, ["--version"], { env: slopoEnv(env) }).stdout;
  if (!version.includes(`Slopo ${PINNED.slopo.version}`)) {
    throw new Error(`slopo 版本不符，期望 ${PINNED.slopo.version}，实际输出：${version.trim().split("\n")[0]}`);
  }
  log(`slopo 已就绪：${version.trim().split("\n")[0]}`);
}

// ---------------------------------------------------------------------------
// 本机向量服务
// ---------------------------------------------------------------------------

export async function isServerHealthy(port = EMBEDDING_PORT) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}

/** 解析 `tasklist /FO CSV /NH` 的一行，返回映像名；没有匹配进程时返回 null。 */
export function parseTasklistImageName(output) {
  const first = String(output)
    .split(/\r?\n/)
    .find(line => line.startsWith('"'));
  return first ? first.split('","')[0].replace(/^"/, "") : null;
}

function readPid(pidFile) {
  if (!existsSync(pidFile)) return null;
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export async function startServer(paths, threads, log = console.log) {
  assertWindowsHost();
  if (await isServerHealthy()) {
    log(`向量服务已在运行（127.0.0.1:${EMBEDDING_PORT}），沿用现有服务`);
    return false;
  }
  if (!existsSync(paths.llamaServerExe) || !existsSync(paths.modelFile)) {
    throw new Error("缺少 llama.cpp 或向量模型，请先运行：node scripts/dup-tools.mjs install server");
  }
  mkdirSync(paths.serverDir, { recursive: true });
  const logFd = openSync(paths.serverLogFile, "a");
  const child = spawnHidden(paths.llamaServerExe, buildLlamaServerArgs({ modelFile: paths.modelFile, threads }), {
    cwd: paths.llamaDir,
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  child.unref();
  writeFileSync(paths.serverPidFile, String(child.pid));
  try {
    os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    log("提示：未能降低向量服务的进程优先级");
  }
  for (let waited = 0; waited < 120_000; waited += 500) {
    if (await isServerHealthy()) {
      log(`向量服务已启动（PID ${child.pid}，${threads} 个线程，低优先级），日志：${paths.serverLogFile}`);
      return true;
    }
    await new Promise(done => setTimeout(done, 500));
  }
  stopServer(paths, log);
  throw new Error(`向量服务 120 秒内未就绪，详见 ${paths.serverLogFile}`);
}

export function stopServer(paths, log = console.log) {
  const pid = readPid(paths.serverPidFile);
  if (!pid) {
    log("没有记录到由本脚本启动的向量服务");
    return false;
  }
  const listing = spawnHiddenSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8" });
  const image = parseTasklistImageName(listing.stdout);
  rmSync(paths.serverPidFile, { force: true });
  if (image === null) {
    log(`PID ${pid} 已不存在，已清除记录`);
    return false;
  }
  // PID 可能被系统复用：映像名不是 llama-server.exe 时只清除记录，绝不终止。
  if (image.toLowerCase() !== "llama-server.exe") {
    log(`PID ${pid} 现属于 ${image}，不是向量服务；已清除过期记录且未终止该进程`);
    return false;
  }
  runChecked("taskkill", ["/PID", String(pid), "/T", "/F"]);
  log(`已停止向量服务（PID ${pid}）`);
  return true;
}

// ---------------------------------------------------------------------------
// 命令实现
// ---------------------------------------------------------------------------

async function commandInstall({ targets }, repoRoot, log) {
  assertWindowsHost();
  const paths = toolPaths(repoRoot);
  if (targets.includes("slopo")) installSlopo(paths, repoRoot, log);
  if (targets.includes("server")) await installServer(paths, log);
  if (targets.includes("maat")) await installMaat(paths, log);
  log(`安装完成。工具目录：${paths.root}（已被 .gitignore 忽略）`);
  return 0;
}

async function commandStatus(repoRoot, log) {
  const paths = toolPaths(repoRoot);
  const mark = ok => (ok ? "已安装" : "未安装");
  log(`工具目录：${paths.root}`);
  log(`slopo ${PINNED.slopo.version}：${mark(existsSync(paths.slopoExe))}`);
  log(`llama.cpp ${PINNED.llama.version}：${mark(existsSync(paths.llamaServerExe))}`);
  log(`向量模型 ${PINNED.model.fileName}：${mark(existsSync(paths.modelFile))}`);
  log(`code-maat ${PINNED.maat.version}：${mark(existsSync(paths.maatJar))}`);
  log(`向量服务 127.0.0.1:${EMBEDDING_PORT}：${(await isServerHealthy()) ? "运行中" : "未运行"}`);
  return 0;
}

async function commandServer({ action, threads }, repoRoot, log) {
  const paths = toolPaths(repoRoot);
  if (action === "start") await startServer(paths, threads, log);
  else if (action === "stop") stopServer(paths, log);
  else log(`向量服务 127.0.0.1:${EMBEDDING_PORT}：${(await isServerHealthy()) ? "运行中" : "未运行"}`);
  return 0;
}

async function commandSlopo({ threads, keepServer, config, slopoArgs }, repoRoot, log) {
  assertWindowsHost();
  const paths = toolPaths(repoRoot);
  if (!existsSync(paths.slopoExe)) {
    throw new Error("尚未安装 slopo，请先运行：node scripts/dup-tools.mjs install");
  }
  const configPath = resolve(repoRoot, config);
  assertLocalEmbeddingConfig(readFileSync(configPath, "utf8"), config);
  mkdirSync(paths.slopoStateDir, { recursive: true });

  const startedByUs = needsEmbeddingServer(slopoArgs) ? await startServer(paths, threads, log) : false;
  const onInterrupt = () => {
    if (startedByUs && !keepServer) stopServer(paths, log);
    process.exit(130);
  };
  process.once("SIGINT", onInterrupt);
  try {
    const child = spawnHidden(paths.slopoExe, ["--config", config, ...slopoArgs], { cwd: repoRoot, env: slopoEnv(process.env), stdio: "inherit" });
    return await new Promise((done, fail) => {
      child.on("error", fail);
      child.on("exit", code => done(code ?? 1));
    });
  } finally {
    process.removeListener("SIGINT", onInterrupt);
    if (startedByUs && !keepServer) stopServer(paths, log);
  }
}

function commandCochange({ since, top, minCoupling, crossBackend }, repoRoot, log) {
  const paths = toolPaths(repoRoot);
  if (!existsSync(paths.maatJar)) {
    throw new Error("尚未安装 code-maat，请先运行：node scripts/dup-tools.mjs install maat");
  }
  const outDir = join(repoRoot, "temp", "dup-tools");
  mkdirSync(outDir, { recursive: true });
  const gitLog = runChecked("git", buildGitLogArgs(since), { cwd: repoRoot }).stdout;
  const logFile = join(outDir, "gitlog.txt");
  writeFileSync(logFile, gitLog, "utf8");
  const maatArgs = [
    "-jar",
    paths.maatJar,
    "-l",
    logFile,
    "-c",
    "git2",
    "-a",
    "coupling",
    "--min-revs",
    "5",
    "--min-shared-revs",
    "5",
    "--min-coupling",
    String(minCoupling),
  ];
  const csv = runChecked(process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java.exe") : "java", maatArgs, { cwd: repoRoot }).stdout;
  writeFileSync(join(outDir, "cochange-raw.csv"), csv, "utf8");
  const tracked = runChecked("git", ["--no-pager", "-c", "core.quotepath=false", "ls-files"], { cwd: repoRoot }).stdout.split(/\r?\n/).filter(Boolean);
  const pairs = selectCochangePairs(parseCouplingCsv(csv), tracked, { crossBackendOnly: crossBackend, top });
  log(
    `共同修改排行（${since ? `${since} 起` : "全部历史"}，生产 .rs/.js，共同修改比例 ≥ ${minCoupling}%，前 ${top} 对；原始结果：${join(outDir, "cochange-raw.csv")}）`,
  );
  log("比例\t平均修改次数\t跨后端\t文件 A\t文件 B");
  for (const pair of pairs) {
    log(`${pair.degree}%\t${pair.averageRevs}\t${pair.crossBackend ? "是" : ""}\t${pair.entity}\t${pair.coupled}`);
  }
  if (pairs.length === 0) log("没有满足条件的文件对");
  return 0;
}

export async function runCli(argv, repoRoot = REPO_ROOT, log = console.log) {
  const parsed = parseCliArgs(argv);
  if (parsed.command === "install") return commandInstall(parsed, repoRoot, log);
  if (parsed.command === "status") return commandStatus(repoRoot, log);
  if (parsed.command === "server") return commandServer(parsed, repoRoot, log);
  if (parsed.command === "slopo") return commandSlopo(parsed, repoRoot, log);
  return commandCochange(parsed, repoRoot, log);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    code => {
      process.exitCode = code;
    },
    err => {
      console.error(`dup-tools 执行失败：${err?.message || err}`);
      process.exitCode = 1;
    },
  );
}
