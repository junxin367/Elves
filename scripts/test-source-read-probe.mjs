/**
 * ARCH-R14 运行时前端源码读取探针（通过 `NODE_OPTIONS=--import=<url>` 预加载）。
 *
 * 按复核执行提示词 R14 口径：
 * 1. 包装 `fs.readFileSync`、`fs.readFile`、`fs.promises.readFile`（含 `node:fs/promises`）、
 *    `fs.createReadStream`，随后调用 `module.syncBuiltinESMExports()` 使命名 ESM 导入同步生效；
 * 2. 以 `process.argv[1]` 归属到对应测试文件（若测试再派生子进程则沿用 `ELVES_SOURCE_READ_PROBE_OWNER`）；
 * 3. 记录对 `<repoRoot>/assets/harness` 下 JS 文件（排除 `vendor/` 与构建产物 `management/`）的去重读取；
 * 4. 仅排除三类合法读取：调用栈含 `harness-esm-loader.mjs` 的模块加载、
 *    `check-harness-assets.mjs`/`sync-harness-preloads.mjs`/`check-arch-ratchets.mjs` 自身扫描，
 *    以及按 ARCH-R15 方案 A 经 `harness-browser-static-server.mjs` 向真实 `http.ServerResponse` 下发给无头浏览器的静态资源
 *    （该模块强制校验真实 socket 响应且不向调用方返回任何源码字节，普通测试读盘仍 100% 记账拦截）。
 */

import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROBE_ROOT_RAW = process.env.ELVES_SOURCE_READ_PROBE_ROOT;
const PROBE_LOG_DIR = process.env.ELVES_SOURCE_READ_PROBE_DIR;
const PROBE_LOG_PATH = process.env.ELVES_SOURCE_READ_PROBE_LOG;

const IGNORED_STACK_SCRIPTS = [
  "node:internal/modules/esm/load:",
  "node:internal/modules/esm/get_format:",
  "node:internal/modules/cjs/loader:",
  "harness-esm-loader.mjs",
  // ARCH-R15 方案 A（按默认推荐落地）：仅豁免向真实无头浏览器 HTTP 响应静态资源的共享服务模块，
  // 该模块强制校验 `http.ServerResponse` + 真实 socket 且不向调用方返回文件内容，避免任何测试借道读源码。
  "harness-browser-static-server.mjs",
  "check-harness-assets.mjs",
  "sync-harness-preloads.mjs",
  "check-arch-ratchets.mjs",
];

function normalizeForCompare(absPath) {
  let p = resolve(String(absPath || "")).replaceAll("\\", "/");
  if (process.platform === "win32" && /^[A-Z]:\//.test(p)) {
    p = p[0].toLowerCase() + p.slice(1);
  }
  return p;
}

function normalizeRelPath(relPath) {
  return String(relPath || "").replaceAll("\\", "/").replace(/^\.\//, "");
}

function coercePathLike(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) {
    if (input.protocol !== "file:") return null;
    try {
      return fileURLToPath(input);
    } catch {
      return null;
    }
  }
  if (Buffer.isBuffer(input)) return input.toString("utf8");
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString("utf8");
  }
  return null;
}

if (PROBE_ROOT_RAW && (PROBE_LOG_DIR || PROBE_LOG_PATH)) {
  const repoRootAbs = resolve(PROBE_ROOT_RAW);
  const repoRootCmp = normalizeForCompare(repoRootAbs);
  const harnessPrefixCmp = `${repoRootCmp}/assets/harness/`;
  const origAppendFileSync = fs.appendFileSync.bind(fs);
  const perProcessLogPath = PROBE_LOG_DIR
    ? resolve(PROBE_LOG_DIR, `pid-${process.pid}-${Math.random().toString(36).slice(2, 10)}.ndjson`)
    : PROBE_LOG_PATH;

  function resolveCurrentTestFile() {
    const argv1 = process.argv[1];
    if (argv1) {
      const argvCmp = normalizeForCompare(argv1);
      if (argvCmp.startsWith(`${repoRootCmp}/`)) {
        const rel = normalizeRelPath(argvCmp.slice(repoRootCmp.length + 1));
        if (IGNORED_STACK_SCRIPTS.some(name => rel.endsWith(`/${name}`) || rel === name)) {
          return null;
        }
        process.env.ELVES_SOURCE_READ_PROBE_OWNER = rel;
        return rel;
      }
      // 显式相对/测试子进程路径兜底
      const relFallback = normalizeRelPath(relative(repoRootAbs, resolve(argv1)));
      if (relFallback && !relFallback.startsWith("..") && !IGNORED_STACK_SCRIPTS.some(name => relFallback.endsWith(name))) {
        process.env.ELVES_SOURCE_READ_PROBE_OWNER = relFallback;
        return relFallback;
      }
    }
    if (process.env.ELVES_SOURCE_READ_PROBE_OWNER) {
      return normalizeRelPath(process.env.ELVES_SOURCE_READ_PROBE_OWNER);
    }
    return argv1 ? normalizeRelPath(argv1) : null;
  }

  const ownerTestFile = resolveCurrentTestFile();
  const recordedTargets = new Set();

  function recordIfHarnessJs(pathInput) {
    if (!ownerTestFile) return;
    const rawPath = coercePathLike(pathInput);
    if (!rawPath) return;

    let absCmp;
    try {
      absCmp = normalizeForCompare(rawPath);
    } catch {
      return;
    }
    if (!absCmp.startsWith(harnessPrefixCmp)) return;

    const targetRel = `assets/harness/${absCmp.slice(harnessPrefixCmp.length)}`;
    if (!/\.(?:m?js)$/i.test(targetRel)) return;
    if (targetRel.includes("/vendor/") || targetRel.startsWith("assets/harness/management/")) return;

    const stack = new Error().stack || "";
    for (const ignored of IGNORED_STACK_SCRIPTS) {
      if (stack.includes(ignored)) return;
    }

    const dedupKey = `${ownerTestFile}\0${targetRel}`;
    if (recordedTargets.has(dedupKey)) return;
    recordedTargets.add(dedupKey);

    try {
      origAppendFileSync(
        perProcessLogPath,
        `${JSON.stringify({ testFile: ownerTestFile, target: targetRel })}\n`,
        "utf8"
      );
    } catch {
      // 探针日志写入失败不干扰被测用例本身
    }
  }

  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = function patchedReadFileSync(filePath, ...rest) {
    recordIfHarnessJs(filePath);
    return origReadFileSync.call(this, filePath, ...rest);
  };

  const origReadFile = fs.readFile;
  fs.readFile = function patchedReadFile(filePath, ...rest) {
    recordIfHarnessJs(filePath);
    return origReadFile.call(this, filePath, ...rest);
  };

  const origCreateReadStream = fs.createReadStream;
  fs.createReadStream = function patchedCreateReadStream(filePath, ...rest) {
    recordIfHarnessJs(filePath);
    return origCreateReadStream.call(this, filePath, ...rest);
  };

  const origPromisesReadFile = fs.promises.readFile;
  const patchedPromisesReadFile = function patchedPromisesReadFile(filePath, ...rest) {
    recordIfHarnessJs(filePath);
    return origPromisesReadFile.call(this, filePath, ...rest);
  };
  fs.promises.readFile = patchedPromisesReadFile;

  if (fsPromises && fsPromises.readFile !== patchedPromisesReadFile) {
    const origModulePromisesReadFile = fsPromises.readFile;
    fsPromises.readFile = function patchedModulePromisesReadFile(filePath, ...rest) {
      recordIfHarnessJs(filePath);
      return origModulePromisesReadFile.call(this, filePath, ...rest);
    };
  }

  syncBuiltinESMExports();
}
