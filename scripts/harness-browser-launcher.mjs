// 统一的无头浏览器测试启动原语（TEST-001 根治方案）：
//
// 背景与双层防线约束（必须保留，不得回退为直接拉起系统 Chrome + 空白配置目录）：
// 1. 在非域控且设置了本地密码的 Windows 主机上，完整 Chrome / Edge（含 Playwright 完整版 Chromium）启动空白
//    --user-data-dir 时，chrome/browser/password_manager/password_manager_util_win.cc 中的 CheckBlankPasswordWithPrefs
//    因 Local State 缺少 password_manager.os_password_last_changed 缓存，会调用
//    LogonUser(username, ".", "", LOGON32_LOGON_INTERACTIVE) 探测空密码，每次启动都会产生 Windows 安全日志 4625
//    认证失败事件；自动化测试短时间连续启动 >= 10 次即会触发 4740 本地账户锁定。
// 2. 第一道防线：优先选用隔离的 Playwright chrome-headless-shell 二进制（纯 headless 壳，不编译进 password_manager
//    与 LogonUserW），其次 Playwright 隔离 chromium，最后才兜底系统 Chrome / Edge（确保 CI windows-latest 可运行）。
// 3. 第二道防线：每次创建独立临时 --user-data-dir 时，在启动浏览器前预置最小干净 Local State
//    （password_manager.os_password_blank=false 及大于当前系统时间的 Windows epoch 微秒级 os_password_last_changed），
//    使完整 Chrome / Edge / Playwright Chromium 命中缓存（need_recheck=false），完全跳过 LogonUser 探空密码，
//    同时保持每次测试完全隔离，绝不读写或共享用户真实浏览器配置目录。
// 4. 所有子进程统一通过 scripts/hidden-process.mjs 的 spawnHidden 无窗口启动（遵循 AGENTS.md 后台无闪窗强制约束）。

import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnHidden, spawnHiddenSync } from "./hidden-process.mjs";

// Windows FILETIME 纪元（1601-01-01T00:00:00Z）相对 Unix 纪元（1970-01-01T00:00:00Z）的毫秒偏移量，
// 与 Chromium base::Time::kTimeTToMicrosecondsOffset（11644473600000000LL 微秒）精确一致。
export const WINDOWS_EPOCH_OFFSET_MS = 11644473600000n;

// 预置的 os_password_last_changed 相对当前时间向未来偏移 24 小时，确保严格大于
// NetUserGetInfo 计算的 last_changed = Now() - usri1_password_age（age >= 0），
// 且保持为合法常规时间戳范围，避免使用 INT64_MAX 触发未来版本范围校验或算术溢出。
export const LOCAL_STATE_FUTURE_SKEW_MS = 86400000n;

function extractTrailingRevision(dirName) {
  const match = String(dirName || "").match(/-(\d+)$/);
  return match ? Number(match[1]) : -1;
}

function sortPlaywrightRevisionDirs(dirNames) {
  return [...dirNames].sort((a, b) => {
    const revDiff = extractTrailingRevision(b) - extractTrailingRevision(a);
    if (revDiff !== 0) return revDiff;
    return b.localeCompare(a);
  });
}

function getPlaywrightCacheRoots({ env = process.env, platform = process.platform, homeDir = os.homedir() } = {}) {
  const roots = [];
  const configured = typeof env.PLAYWRIGHT_BROWSERS_PATH === "string" ? env.PLAYWRIGHT_BROWSERS_PATH.trim() : "";
  if (configured && configured !== "0") {
    roots.push(configured);
  }
  if (platform === "win32") {
    if (env.LOCALAPPDATA) {
      roots.push(path.join(env.LOCALAPPDATA, "ms-playwright"));
    }
  } else if (platform === "darwin") {
    if (homeDir) {
      roots.push(path.join(homeDir, "Library", "Caches", "ms-playwright"));
    }
  } else if (homeDir) {
    roots.push(path.join(homeDir, ".cache", "ms-playwright"));
  }
  return [...new Set(roots)];
}

function getHeadlessShellRelativePaths(platform) {
  if (platform === "win32") {
    return [
      path.join("chrome-headless-shell-win64", "chrome-headless-shell.exe"),
      path.join("chrome-headless-shell-win32", "chrome-headless-shell.exe"),
      path.join("chrome-win", "headless_shell.exe"),
    ];
  }
  if (platform === "darwin") {
    return [
      path.join("chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
      path.join("chrome-headless-shell-mac-x64", "chrome-headless-shell"),
      path.join("chrome-mac", "headless_shell"),
    ];
  }
  return [path.join("chrome-headless-shell-linux64", "chrome-headless-shell"), path.join("chrome-linux", "headless_shell")];
}

function getPlaywrightChromiumRelativePaths(platform) {
  if (platform === "win32") {
    return [path.join("chrome-win64", "chrome.exe"), path.join("chrome-win", "chrome.exe")];
  }
  if (platform === "darwin") {
    return [
      path.join("chrome-mac-arm64", "Chromium.app", "Contents", "MacOS", "Chromium"),
      path.join("chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
    ];
  }
  return [path.join("chrome-linux64", "chrome"), path.join("chrome-linux", "chrome")];
}

function getSystemBrowserCandidates(platform) {
  if (platform === "win32") {
    return [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ];
  }
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }
  return ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
}

/**
 * 判断可执行文件是否为 Playwright / Chromium 专用 chrome-headless-shell 精简壳。
 * headless-shell 自身即处于纯无头模式，不传 --headless=new 且不包含完整 Chrome 密码管理器。
 */
export function isHeadlessShellExecutable(exePath) {
  const base = path.basename(String(exePath || "")).toLowerCase();
  return base.includes("headless-shell") || base.includes("headless_shell");
}

/**
 * 构造预置在隔离临时 user-data-dir 中的最小干净 Local State JSON。
 * Chromium PrefService::GetInt64 经由 base::ValueToInt64 读取十进制字符串，因此 os_password_last_changed 必须为字符串类型。
 */
export function buildSafeLocalState(nowMs = Date.now()) {
  const normalizedMs = Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now();
  const safeLastChangedMicros = (BigInt(normalizedMs) + WINDOWS_EPOCH_OFFSET_MS + LOCAL_STATE_FUTURE_SKEW_MS) * 1000n;
  return {
    password_manager: {
      os_password_blank: false,
      os_password_last_changed: safeLastChangedMicros.toString(),
    },
  };
}

/**
 * 创建隔离临时 --user-data-dir 并预置防空密码探测的 Local State。
 */
export async function prepareIsolatedUserDataDir(prefix = "elves-headless-", { baseTmpDir = os.tmpdir(), nowMs = Date.now() } = {}) {
  const userDataDir = await mkdtemp(path.join(baseTmpDir, prefix));
  await writeFile(path.join(userDataDir, "Local State"), JSON.stringify(buildSafeLocalState(nowMs)), "utf8");
  return userDataDir;
}

async function findPlaywrightBrowserInRoots(pwRoots, { dirPrefix, relativePaths, pathExists, readDirEntries }) {
  for (const pwRoot of pwRoots) {
    if (!pwRoot || !pathExists(pwRoot)) continue;
    let names = [];
    try {
      names = await readDirEntries(pwRoot);
    } catch {
      continue;
    }
    const dirs = sortPlaywrightRevisionDirs(names.filter(name => name.startsWith(dirPrefix)));
    for (const dir of dirs) {
      for (const rel of relativePaths) {
        const exe = path.join(pwRoot, dir, rel);
        if (pathExists(exe)) return exe;
      }
    }
  }
  return null;
}

/**
 * 按安全优先级查找无头测试浏览器：
 * 1. 显式环境变量 ELVES_TEST_BROWSER；
 * 2. Playwright 缓存中的 chrome-headless-shell（无密码管理器/无 LogonUserW，首选）；
 * 3. Playwright 缓存中的隔离完整 Chromium；
 * 4. 系统安装的 Chrome / Edge / Chromium（受 Local State 预置第二道防线保护，用于 CI 兜底）。
 */
export async function findHeadlessBrowserExecutable({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  pathExists = existsSync,
  readDirEntries = readdir,
} = {}) {
  const override = typeof env.ELVES_TEST_BROWSER === "string" ? env.ELVES_TEST_BROWSER.trim() : "";
  if (override && pathExists(override)) {
    return override;
  }

  const pwRoots = getPlaywrightCacheRoots({ env, platform, homeDir });

  // 第 1 优先级：Playwright chrome-headless-shell
  const headlessExe = await findPlaywrightBrowserInRoots(pwRoots, {
    dirPrefix: "chromium_headless_shell-",
    relativePaths: getHeadlessShellRelativePaths(platform),
    pathExists,
    readDirEntries,
  });
  if (headlessExe) return headlessExe;

  // 第 2 优先级：Playwright 隔离完整 Chromium
  const chromiumExe = await findPlaywrightBrowserInRoots(pwRoots, {
    dirPrefix: "chromium-",
    relativePaths: getPlaywrightChromiumRelativePaths(platform),
    pathExists,
    readDirEntries,
  });
  if (chromiumExe) return chromiumExe;

  // 第 3 优先级：系统浏览器兜底（受 Local State 预置保护，保障无 Playwright 缓存环境与 CI 正常执行）
  for (const file of getSystemBrowserCandidates(platform)) {
    if (pathExists(file)) return file;
  }

  return null;
}

// 用户要求（2026-12-13）：处理 GitHub Actions 上 3 个真实浏览器用例必败（OPT-002 菜单淡出、Suite-13 子智能体列表过渡、星轨彗星光晕相位），让 CI 与本机一致。
// 原因：这些用例按“正常动画”编写；CI（windows-latest）未安装 Playwright 浏览器，启动器回退到系统 Chrome，按推断其 prefers-reduced-motion 为 reduce，
// 菜单被直接移除、光晕 animation:none、列表立即隐藏（本机用 --force-prefers-reduced-motion 复现出与 CI 逐字相同的 3 条错误）；本机的 chrome-headless-shell 恒为 no-preference。
// 约束：
// 1. 启动器固定 no-preference，测试结果不得取决于运行机器的系统动画设置；验证 reduce 的用例必须自行用 CDP Emulation.setEmulatedMedia 显式模拟（现有用例均已如此）。
// 2. 实测该参数可覆盖 --force-prefers-reduced-motion（用它模拟系统开启减少动态；headless-shell 151、Playwright Chromium 151、系统 Chrome 159 均验证），
//    尚未在真实的系统“减少动画”设置下验证；Chromium 只认最后一个 --blink-settings，需要追加其它 Blink 设置时必须合并进同一个参数，否则会覆盖本项。
// 3. 回归用例：scripts/session-active-sync.test.mjs 中“强制 reduce 的浏览器经启动器后仍为 no-preference”。
export const NO_REDUCED_MOTION_BLINK_ARG = "--blink-settings=prefersReducedMotion=false";

/**
 * 生成安全的无头浏览器启动参数，自动区分 chrome-headless-shell 与完整 Chrome / Edge。
 */
export function buildHeadlessBrowserArgs({ executablePath, userDataDir, windowSize = "", noSandbox = true, extraArgs = [], startUrl = "about:blank" }) {
  const headlessShell = isHeadlessShellExecutable(executablePath);
  const args = [];
  if (!headlessShell) {
    args.push("--headless=new");
  }
  args.push("--disable-gpu");
  if (noSandbox) {
    args.push("--no-sandbox");
  }
  args.push("--disable-background-networking");
  args.push(NO_REDUCED_MOTION_BLINK_ARG);
  if (!headlessShell) {
    args.push("--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--password-store=basic", "--use-mock-keychain");
  }
  args.push("--remote-debugging-port=0");
  if (windowSize) {
    args.push(`--window-size=${windowSize}`);
  }
  args.push(`--user-data-dir=${userDataDir}`);
  for (const item of extraArgs) {
    if (item) args.push(String(item));
  }
  if (startUrl) {
    args.push(startUrl);
  }
  return args;
}

const pendingUserDataDirs = new Set();
let beforeExitFlushRegistered = false;

function ensureBeforeExitFlushRegistered() {
  if (beforeExitFlushRegistered) return;
  beforeExitFlushRegistered = true;
  process.on("beforeExit", () => {
    if (pendingUserDataDirs.size > 0) {
      void flushPendingBrowserUserDataDirs({ waitRetry: true });
    }
  });
}

async function removeUserDataDirWithRetry(userDataDir, procPid = null, delays = [0, 100, 200, 400, 800, 1200, 1500]) {
  let killedTree = false;
  for (let i = 0; i < delays.length; i += 1) {
    const delayMs = delays[i];
    if (delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    try {
      await rm(userDataDir, { recursive: true, force: true });
      pendingUserDataDirs.delete(userDataDir);
      return true;
    } catch {
      // Windows 并发退出时偶发子进程短时占用 chrome_debug.log / DIPS-wal，遇阻时强制清理进程树并退避重试
      if (!killedTree && i >= 1 && process.platform === "win32" && procPid) {
        killedTree = true;
        try {
          spawnHiddenSync("taskkill", ["/PID", String(procPid), "/T", "/F"], { encoding: "utf8" });
        } catch {}
      }
    }
  }
  if (existsSync(userDataDir)) {
    pendingUserDataDirs.add(userDataDir);
    ensureBeforeExitFlushRegistered();
    return false;
  }
  pendingUserDataDirs.delete(userDataDir);
  return true;
}

/** 集中回收本进程内因 Windows 文件句柄延迟释放而暂留的临时浏览器配置目录，绝不触碰其他进程的目录。 */
export async function flushPendingBrowserUserDataDirs({ waitRetry = true } = {}) {
  for (const dir of [...pendingUserDataDirs]) {
    if (!existsSync(dir)) {
      pendingUserDataDirs.delete(dir);
      continue;
    }
    await removeUserDataDirWithRetry(dir, null, waitRetry ? [0, 300, 600, 1200, 2000] : [0]);
  }
  return pendingUserDataDirs.size;
}

function waitForWebSocketOpen(ws, { timeoutMs, timeoutMessage }) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      "error",
      err => {
        clearTimeout(timer);
        reject(err);
      },
      { once: true },
    );
  });
}

async function closeBrowserGracefully(wsBrowserUrl, proc) {
  if (proc.exitCode !== null || proc.killed) return;

  const waitForExit = timeoutMs =>
    new Promise(resolve => {
      if (proc.exitCode !== null) {
        resolve(true);
        return;
      }
      let settled = false;
      const done = exited => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.off("exit", onExit);
        resolve(exited);
      };
      const onExit = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      proc.once("exit", onExit);
    });

  if (wsBrowserUrl) {
    let ws = null;
    try {
      ws = new WebSocket(wsBrowserUrl);
      await waitForWebSocketOpen(ws, { timeoutMs: 600, timeoutMessage: "Browser.close ws open timeout" });
      ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    } catch {
      // 忽略优雅关闭发送失败，回退强制终止
    } finally {
      try {
        ws?.close();
      } catch {}
    }
    const exitedCleanly = await waitForExit(1200);
    if (exitedCleanly) return;
  }

  try {
    proc.kill();
  } catch {}
  await waitForExit(1500);
}

async function discoverPageTarget(debuggingPort, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let lastTargets = [];
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${debuggingPort}/json/list`);
      if (resp.ok) {
        const targets = await resp.json();
        if (Array.isArray(targets)) {
          lastTargets = targets;
          const pageTarget = targets.find(item => item.type === "page" && item.webSocketDebuggerUrl) || targets.find(item => item.webSocketDebuggerUrl);
          if (pageTarget?.webSocketDebuggerUrl) {
            return pageTarget;
          }
        }
      }
    } catch {
      // DevTools HTTP 端口刚监听时短暂重试
    }
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  throw new Error(`未找到可用无头浏览器页面 CDP 目标（port=${debuggingPort}，targets=${JSON.stringify(lastTargets)}）`);
}

function createBrowserControlClient(wsBrowserUrl) {
  let ws = null;
  let readyPromise = null;
  let seq = 0;
  const pending = new Map();

  const rejectAll = err => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    pending.clear();
  };

  const ensureConnected = () => {
    if (readyPromise) return readyPromise;
    ws = new WebSocket(wsBrowserUrl);
    readyPromise = waitForWebSocketOpen(ws, { timeoutMs: 5000, timeoutMessage: "Browser CDP WebSocket 连接超时" });
    ws.addEventListener("message", event => {
      let msg = null;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg?.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(`Browser CDP ${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      }
    });
    ws.addEventListener("close", () => {
      rejectAll(new Error("Browser CDP WebSocket 已关闭"));
    });
    return readyPromise;
  };

  return {
    async send(method, params = {}) {
      await ensureConnected();
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Browser CDP timeout: ${method}`));
        }, 15000);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      rejectAll(new Error("Browser CDP 已主动关闭"));
      try {
        ws?.close();
      } catch {}
      ws = null;
      readyPromise = null;
    },
  };
}

function bindChildKillOnExit(proc) {
  const onProcessExit = () => {
    try {
      if (proc.exitCode === null) proc.kill();
    } catch {}
  };
  process.once("exit", onProcessExit);
  return () => process.off("exit", onProcessExit);
}

/**
 * 启动受双层防线保护的无头浏览器进程，并返回已就绪的 CDP 端点、隔离页面工厂与幂等 close() 句柄。
 */
export async function launchHeadlessBrowserProcess({
  executablePath = "",
  prefix = "elves-headless-",
  windowSize = "",
  noSandbox = true,
  extraArgs = [],
  timeoutMs = 15000,
} = {}) {
  const resolvedExe = executablePath || (await findHeadlessBrowserExecutable());
  if (!resolvedExe) {
    throw new Error("未检测到可用的无头浏览器（chrome-headless-shell / Chromium / Chrome / Edge）");
  }

  const userDataDir = await prepareIsolatedUserDataDir(prefix);
  const args = buildHeadlessBrowserArgs({
    executablePath: resolvedExe,
    userDataDir,
    windowSize,
    noSandbox,
    extraArgs,
  });

  const proc = spawnHidden(resolvedExe, args, { stdio: ["ignore", "pipe", "pipe"] });
  let closed = false;
  let wsBrowserUrl = "";
  let browserControl = null;

  const unbindExit = bindChildKillOnExit(proc);

  const close = async () => {
    if (closed) return;
    closed = true;
    unbindExit();
    try {
      browserControl?.close();
    } catch {}
    await closeBrowserGracefully(wsBrowserUrl, proc);
    // 单次关闭仅快速重试 80ms，避免阻塞并发 worker；若 Windows 句柄暂占则入队由后续关闭顺手清理并在退出前统一回收
    await removeUserDataDirWithRetry(userDataDir, proc.pid, [0, 80]);
    if (pendingUserDataDirs.size > 0) {
      await flushPendingBrowserUserDataDirs({ waitRetry: false });
    }
  };

  try {
    wsBrowserUrl = await new Promise((resolve, reject) => {
      let output = "";
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.stderr?.off("data", onData);
        proc.stdout?.off("data", onData);
        proc.off("error", onError);
        proc.off("exit", onExit);
        fn(value);
      };
      const onData = chunk => {
        output += chunk.toString("utf8");
        const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          finish(resolve, match[1]);
        }
      };
      const onError = err => finish(reject, err);
      const onExit = code => finish(reject, new Error(`无头浏览器提前退出（code=${code}）：\n${output}`));
      const timer = setTimeout(() => finish(reject, new Error(`无头浏览器启动超时（${timeoutMs}ms）：\n${output}`)), timeoutMs);
      proc.stderr?.on("data", onData);
      proc.stdout?.on("data", onData);
      proc.once("error", onError);
      proc.once("exit", onExit);
    });

    const debuggingPort = Number(new URL(wsBrowserUrl).port);
    const pageTarget = await discoverPageTarget(debuggingPort);
    browserControl = createBrowserControlClient(wsBrowserUrl);

    /**
     * 在同一无头浏览器进程内创建一个完全隔离的 BrowserContext + 独立页面目标（隔离 Cookie/localStorage/缓存），
     * 供同一测试文件的多个用例复用单个浏览器进程而互不污染状态（ARCH-R29）。
     */
    const openIsolatedPage = async ({ url = "about:blank" } = {}) => {
      const { browserContextId } = await browserControl.send("Target.createBrowserContext", {
        disposeOnDetach: true,
      });
      let targetId = "";
      try {
        const created = await browserControl.send("Target.createTarget", {
          url,
          browserContextId,
        });
        targetId = created.targetId;
      } catch (err) {
        try {
          await browserControl.send("Target.disposeBrowserContext", { browserContextId });
        } catch {}
        throw err;
      }
      const pageWsUrl = `ws://127.0.0.1:${debuggingPort}/devtools/page/${targetId}`;
      let pageClosed = false;
      return {
        targetId,
        browserContextId,
        pageWsUrl,
        async close() {
          if (pageClosed) return;
          pageClosed = true;
          if (closed) return;
          try {
            await browserControl.send("Target.closeTarget", { targetId });
          } catch {}
          try {
            await browserControl.send("Target.disposeBrowserContext", { browserContextId });
          } catch {}
        },
      };
    };

    return {
      executablePath: resolvedExe,
      isHeadlessShell: isHeadlessShellExecutable(resolvedExe),
      proc,
      userDataDir,
      wsBrowserUrl,
      debuggingPort,
      pageTarget,
      pageWsUrl: pageTarget.webSocketDebuggerUrl,
      openIsolatedPage,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

/**
 * 统一受控启动 Elves Debug 独立客户端（OPT-043 回放与真窗帧率测量）。
 * 放在本启动原语模块内以集中管理所有带远程调试端口参数的启动路径，确保经 spawnHidden 无闪窗启动，
 * 且绝不触碰正式版 elves.exe。
 */
export function resolveMainRepoRoot(fromDir = import.meta.dirname) {
  const candidate = path.resolve(fromDir, "..");
  // 若当前处于 .worktrees/<name> 工作树内，主工作区位于其上两级
  const parentName = path.basename(path.dirname(candidate));
  if (parentName === ".worktrees") {
    return path.resolve(candidate, "../..");
  }
  return candidate;
}

export function findElvesDebugExecutable({ executablePath = "", repoRoot = "" } = {}) {
  if (executablePath && existsSync(executablePath)) return path.resolve(executablePath);
  const roots = [repoRoot ? path.resolve(repoRoot) : "", resolveMainRepoRoot()].filter(Boolean);
  for (const root of [...new Set(roots)]) {
    const exe = path.join(root, "target", "release-fast", "elves-debug.exe");
    if (existsSync(exe)) return exe;
  }
  return null;
}

export function isElvesDebugRunning() {
  if (process.platform !== "win32") return false;
  const res = spawnHiddenSync("tasklist", ["/FI", "IMAGENAME eq elves-debug.exe", "/FO", "CSV", "/NH"], {
    encoding: "utf8",
  });
  return res.status === 0 && /"elves-debug\.exe"/i.test(res.stdout || "");
}

export async function launchElvesDebugProcess({ executablePath = "", repoRoot = "", replayUrl = "", enableRemoteDebugging = true, timeoutMs = 35000 } = {}) {
  const exe = findElvesDebugExecutable({ executablePath, repoRoot });
  if (!exe) {
    const err = new Error("未找到 target/release-fast/elves-debug.exe，请先在主工作区构建 Elves Debug");
    err.isEnvError = true;
    throw err;
  }
  if (isElvesDebugRunning()) {
    const err = new Error("检测到已有 Elves Debug 正在运行，为避免干扰当前窗口已中止启动");
    err.isEnvError = true;
    throw err;
  }

  const endpointPath = path.join(os.homedir(), ".elves-debug", "devtools-endpoint.json");
  let prevStartedAt = 0;
  try {
    prevStartedAt = JSON.parse(readFileSync(endpointPath, "utf8")).startedAtMs || 0;
  } catch {}

  const args = [];
  if (replayUrl) args.push(`--replay-url=${replayUrl}`);
  if (enableRemoteDebugging) args.push("--remote-debugging-port=auto");

  const proc = spawnHidden(exe, args, { stdio: "ignore" });
  let closed = false;
  const unbindExit = bindChildKillOnExit(proc);

  const close = async () => {
    if (closed) return;
    closed = true;
    unbindExit();
    try {
      if (proc.exitCode === null) proc.kill();
    } catch {}
    // 等待进程退出，超时后强制终止进程树，防止遗留本会话拉起的 elves-debug.exe 窗口
    const deadline = Date.now() + 2500;
    while (proc.exitCode === null && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (proc.exitCode === null && process.platform === "win32" && proc.pid) {
      spawnHiddenSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { encoding: "utf8" });
    }
  };

  if (!enableRemoteDebugging) {
    return { executablePath: exe, proc, port: null, pageWsUrl: null, close };
  }

  try {
    const deadline = Date.now() + timeoutMs;
    let endpoint = null;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        throw new Error(`Elves Debug 提前退出（exitCode=${proc.exitCode}）`);
      }
      try {
        const parsed = JSON.parse(readFileSync(endpointPath, "utf8"));
        if (parsed.port && parsed.startedAtMs > prevStartedAt) {
          endpoint = parsed;
          break;
        }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (!endpoint) {
      throw new Error("等待 Elves Debug 远程调试端点就绪超时");
    }

    const pageTarget = await discoverPageTarget(endpoint.port, 12000);
    return {
      executablePath: exe,
      proc,
      port: endpoint.port,
      endpoint,
      pageTarget,
      pageWsUrl: pageTarget.webSocketDebuggerUrl,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
