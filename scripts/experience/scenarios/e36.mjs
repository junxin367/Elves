// E36（阶段 3.9 / OPT-052）：入口闭包 <= 1.25 MiB、预览零加载编辑器分包、storage 单一监听与多会话淘汰 V8 堆零残留。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { validateWorkspaceAppBuildBudgets } from "../../check-harness-assets.mjs";
import { openIsolatedCdpPage, waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, flushPendingBrowserUserDataDirs, launchHeadlessBrowserProcess } from "../../harness-browser-launcher.mjs";
import { startMockHarnessServer } from "../../parity/mock-harness-server.mjs";
import { buildStorageSeedScript } from "../../parity/page-determinism.mjs";
import { PROBE_SOURCE, makeCheckResult, sleep } from "../probe.mjs";
import { REPO_ROOT, buildHistory, switchThreadInApp } from "../replay.mjs";

const RERUN_CMD = "npm run experience:check -- --only E36";
const PREVIEW_SEL = '[data-slot="elves-file-preview-standalone"]';
const PRIORITY_PREFIX = "elves-priority-status-order-v1:";
const THREAD_IDS = Array.from({ length: 8 }, (_, i) => `th-e36-${i + 1}`);
const TURN_MARKER = "E36_EVICT_TURN_MARKER_T1_PAYLOAD_9F2A";
const BLOB_MARKER = "E36_EVICT_BLOB_MARKER_T1_PAYLOAD_7C4E";
const ACTIVE_CONTROL_MARKER = "E36_ACTIVE_CONTROL_MARKER_T8_PAYLOAD_4D1B";
const BLOB_ID = "blob-e36-t1-diff";
const ENTRY_SCRIPT_RE = /\/app\/workspace-islands\.js(?:\?|$)/i;
const COMPOSER_CHUNK_RE = /\/app\/.*(?:composer-dock|prosemirror-prompt)[^/]*\.js(?:\?|$)/i;
const CMD_RENDERED_EXPR = `Boolean(document.querySelector('[data-item-id="e36-cmd"], [data-activity-item-ids~="e36-cmd"]'))`;
const HYDRATED_DIFF_EXPR = `document.querySelector('[data-role="edited-files-summary-card"] .diff-added')?.textContent?.trim() === "+1"`;
const DESKTOP_BRIDGE =
  'window.__ELVES_CLIENT__ = { open: () => Promise.resolve(), openPreview: () => Promise.resolve(), openExternal: () => Promise.resolve(), addProject: () => Promise.resolve(), recoverAuthentication: () => Promise.resolve(), getSystemTheme: () => "light", checkUpdate: () => Promise.resolve({ state: "idle", hasUpdate: false }) };';
function installStorageProbeInPage() {
  const origAdd = window.addEventListener.bind(window);
  const origRemove = window.removeEventListener.bind(window);
  const origGet = Storage.prototype.getItem;
  const wrapped = new Map();
  let probeKey = null;
  let storageHit = false;
  let readers = 0;
  Storage.prototype.getItem = function (k) {
    if (probeKey && k === probeKey) storageHit = true;
    return origGet.call(this, k);
  };
  window.addEventListener = (type, fn, opts) => {
    if (type !== "storage" || typeof fn !== "function") return origAdd(type, fn, opts);
    if (!wrapped.has(fn)) {
      wrapped.set(fn, function (ev) {
        if (!probeKey || !ev || ev.key !== probeKey) return fn.call(this, ev);
        let mask = 0;
        storageHit = false;
        const proxy = new Proxy(ev, {
          get: (t, p) => {
            if (p === "key") mask |= 1;
            if (p === "newValue") mask |= 2;
            const v = Reflect.get(t, p, t);
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
        try {
          return fn.call(this, proxy);
        } finally {
          if (mask & 1 && (mask & 2 || storageHit)) readers += 1;
          storageHit = false;
        }
      });
    }
    return origAdd(type, wrapped.get(fn), opts);
  };
  window.removeEventListener = (type, fn, opts) => origRemove(type, type === "storage" ? (wrapped.get(fn) ?? fn) : fn, opts);
  window.__e36StorageProbe = {
    measure(key, payload) {
      probeKey = key;
      readers = 0;
      try {
        window.dispatchEvent(new StorageEvent("storage", { key, newValue: payload, oldValue: null, url: location.href }));
      } finally {
        probeKey = null;
      }
      return readers;
    },
  };
}
export const E36_DEFAULT_LIMITS = Object.freeze({
  "E36.entryStaticGraphBytes": 1310720,
  "E36.previewLoadedComposerChunks": 0,
  "E36.priorityStorageReaders": 1,
  "E36.retainedEvictedThreadMarkers": 0,
});
const resolveLimit = (limits, key) => (typeof limits?.[key] === "number" && Number.isFinite(limits[key]) ? limits[key] : E36_DEFAULT_LIMITS[key]);
const waitOk = (cdp, expr, timeoutMs) => waitForPageCondition(cdp, expr, { timeoutMs, intervalMs: 50 }).catch(() => false);
const readUxErrors = cdp => cdp.eval(`Array.isArray(window.__ux?.errors) ? [...window.__ux.errors] : []`);
async function withIsolatedPage(browser, initScript, fn) {
  const session = await openIsolatedCdpPage(browser, { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
  try {
    await session.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: initScript });
    return await fn(session.cdp);
  } finally {
    await session.close();
  }
}
function measureEntryStaticClosure(assetRoot) {
  const appDir = path.join(assetRoot, "app");
  if (!fs.existsSync(path.join(appDir, "workspace-islands.js")))
    return { exists: false, closureBytes: 0, totalBytes: 0, candidateComposerChunks: 0, findings: [] };
  const appFileSizes = new Map();
  const sources = new Map();
  let candidateComposerChunks = 0;
  for (const entry of fs.readdirSync(appDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    const rel = `app/${path.relative(appDir, full).replaceAll("\\", "/")}`;
    appFileSizes.set(rel, fs.statSync(full).size);
    if (COMPOSER_CHUNK_RE.test(`/${rel}`)) candidateComposerChunks += 1;
    if (rel.endsWith(".js") || rel.endsWith(".mjs")) sources.set(rel, fs.readFileSync(full, "utf8"));
  }
  const budget = validateWorkspaceAppBuildBudgets({ appFileSizes, sources, maxTotalBytes: Infinity, maxIslandsStaticClosureBytes: Infinity });
  return { exists: true, candidateComposerChunks, ...budget };
}
async function captureHeapMarkers(cdp, markers) {
  await cdp.send("HeapProfiler.enable");
  await cdp.send("HeapProfiler.collectGarbage");
  await sleep(120);
  await cdp.send("HeapProfiler.collectGarbage");
  const overlap = Math.max(...markers.map(m => m.length));
  const found = new Set();
  let tail = "";
  let snapshotBytes = 0;
  const offChunk = cdp.on("HeapProfiler.addHeapSnapshotChunk", ({ chunk }) => {
    if (typeof chunk !== "string" || !chunk) return;
    snapshotBytes += chunk.length;
    const win = tail + chunk;
    for (const marker of markers) if (!found.has(marker) && win.includes(marker)) found.add(marker);
    tail = win.length > overlap ? win.slice(-overlap) : win;
  });
  try {
    await cdp.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false, treatGlobalObjectsAsRoots: false });
  } finally {
    offChunk();
    await cdp.send("HeapProfiler.disable").catch(() => {});
  }
  return { snapshotBytes, foundMarkers: [...found] };
}
function configureMockForEviction(mock) {
  const stats = { hydrateCalls: 0 };
  const base = mock.getState();
  const tpl = { ...(base.threads["th-beta-1"] || Object.values(base.threads)[0]), backend: "codex", instanceId: "codex:local", status: { type: "idle" } };
  const threads = THREAD_IDS.map((id, i) => ({ ...tpl, id, title: `E36 会话 ${i + 1}`, updatedAt: 1797400000 + (8 - i) * 60 }));
  const t1 = buildHistory(2, { prefix: "e36-t1", rich: false });
  const mkCmd = (id, cmd, out) => ({ id, type: "commandExecution", status: "completed", command: cmd, aggregatedOutput: out, exitCode: 0, durationMs: 80 });
  const stub = { deferred: true, blobId: BLOB_ID, byteLen: 512, preview: "" };
  const fc1 = { id: "e36-fc", type: "fileChange", status: "completed", changes: [{ path: "src/e36.ts", kind: "update", status: "completed", diff: stub }] };
  t1[0].items.splice(1, 0, mkCmd("e36-cmd", "e36", TURN_MARKER), fc1);
  const historyByThread = { ...base.historyByThread, [THREAD_IDS[0]]: t1 };
  for (let i = 1; i < THREAD_IDS.length; i += 1) historyByThread[THREAD_IDS[i]] = buildHistory(2, { prefix: `e36-t${i + 1}`, rich: false });
  historyByThread[THREAD_IDS[THREAD_IDS.length - 1]][0].items.splice(1, 0, mkCmd("e36-t8-cmd", "e36-ctrl", ACTIVE_CONTROL_MARKER));
  const shared = structuredClone(base.sharedSettings);
  shared.snapshot.settings.sidebar = { ...shared.snapshot.settings.sidebar, mode: "recent", prioritySort: "status" };
  const projects = [{ id: "proj-e36", name: "E36", path: tpl.cwd, cwd: tpl.cwd, threads }];
  const prefs = { mode: "recent", prioritySort: "status" };
  const sidebar = { preferences: prefs, projects, recent: threads, threads, pinnedThreads: [], recentPriorityIds: THREAD_IDS.slice(0, 2) };
  const emptyQ = { queuedMessages: [], queuedEdits: [], queueEpoch: "e36-q", queueRevision: 0 };
  const diffResp = { ok: true, content: `--- a/src/e36.ts\n+++ b/src/e36.ts\n@@ -1,1 +1,1 @@\n-old\n+${BLOB_MARKER}\n` };
  const readOverrideHandler = (action, body) => {
    if (action === "sidebar") return { status: 200, data: sidebar };
    if (action !== "hydrateOutput" || body?.blobId !== BLOB_ID) return null;
    stats.hydrateCalls += 1;
    return { status: 200, data: diffResp };
  };
  const threadsMap = { ...base.threads, ...Object.fromEntries(threads.map(t => [t.id, t])) };
  const queuesByThread = Object.fromEntries(THREAD_IDS.map(id => [id, emptyQ]));
  const basePatch = { streamPhase: "end", approvalMode: "none", sharedSettings: shared, readOverrideHandler };
  mock.setState({ ...basePatch, threads: threadsMap, historyByThread, queuesByThread });
  return stats;
}
async function runPreviewPhase(browser, mock, selectorOverride) {
  return withIsolatedPage(browser, `${DESKTOP_BRIDGE}\n${PROBE_SOURCE}`, async cdp => {
    const parsed = new Set();
    const off = cdp.on("Debugger.scriptParsed", ({ url }) => url && parsed.add(url));
    await cdp.send("Debugger.enable");
    try {
      await cdp.navigateAndWaitLoad(`${mock.baseUrl}/file-preview.html?kind=file&path=src/e36-demo.ts&threadId=${THREAD_IDS[0]}`);
      const sel = JSON.stringify(selectorOverride || PREVIEW_SEL);
      const expr = `Boolean(document.querySelector(${sel})) && (document.querySelector(${sel})?.textContent || "").includes("e36PreviewDemo")`;
      const rendered = Boolean(await waitOk(cdp, expr, selectorOverride ? 2000 : 12000));
      const resources = await cdp.eval(`performance.getEntriesByType("resource").map(e => String(e.name || ""))`);
      const composerChunks = [...new Set([...resources, ...parsed])].filter(u => COMPOSER_CHUNK_RE.test(u));
      const timingSawEntry = resources.some(u => ENTRY_SCRIPT_RE.test(u));
      const errors = [...(await readUxErrors(cdp)), ...cdp.exceptions];
      return { rendered, timingSawEntry, composerChunks, errors };
    } finally {
      off();
      await cdp.send("Debugger.disable").catch(() => {});
    }
  });
}
async function runEvictionPhase(browser, mock, selectorOverride) {
  const stats = configureMockForEviction(mock);
  const seed = `(() => { try { if (sessionStorage.getItem("__ux_seeded")) return; ${buildStorageSeedScript({ theme: "light", skipIndexedDb: true })}; sessionStorage.setItem("__ux_seeded", "1"); } catch {} })();`;
  return withIsolatedPage(browser, `${seed}\n${DESKTOP_BRIDGE}\n${PROBE_SOURCE}\n(${installStorageProbeInPage.toString()})();`, async cdp => {
    await cdp.navigateAndWaitLoad(`${mock.baseUrl}/#thread=${THREAD_IDS[0]}`);
    const paneSel = JSON.stringify(selectorOverride || `.conversation-pane[data-pane-kind="main"][data-thread-id="${THREAD_IDS[0]}"]`);
    const paneExpr = `Boolean(document.querySelector(${paneSel})) && (window.__ux?.scroller?.()?.querySelectorAll('[data-index], .message[data-item-id]').length || 0) > 2`;
    const firstLoaded = Boolean(await waitOk(cdp, paneExpr, selectorOverride ? 2000 : 15000));
    const cmdRendered = firstLoaded && Boolean(await waitOk(cdp, CMD_RENDERED_EXPR, 5000));
    const hydrateApplied = firstLoaded && Boolean(await waitOk(cdp, HYDRATED_DIFF_EXPR, 8000)) && stats.hydrateCalls >= 1;
    let priorityStorageReaders = 0;
    let openedThreads = firstLoaded ? 1 : 0;
    if (firstLoaded) {
      const scope = await cdp.eval(`sessionStorage.getItem("elves-input-owner") || ""`);
      if (scope) {
        const key = JSON.stringify(`${PRIORITY_PREFIX}${encodeURIComponent(scope)}`);
        const payload = JSON.stringify(JSON.stringify({ version: 1, order: [THREAD_IDS[1], THREAD_IDS[0]], pending: [THREAD_IDS[1]] }));
        priorityStorageReaders = await cdp.eval(`window.__e36StorageProbe.measure(${key}, ${payload})`);
      }
      for (let i = 1; i < THREAD_IDS.length; i += 1) {
        await switchThreadInApp(cdp, THREAD_IDS[i], 150);
        openedThreads += 1;
      }
      await sleep(500);
      await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    }
    const ready = firstLoaded && cmdRendered && hydrateApplied && openedThreads === THREAD_IDS.length;
    const markers = [TURN_MARKER, BLOB_MARKER, ACTIVE_CONTROL_MARKER];
    const heap = ready ? await captureHeapMarkers(cdp, markers) : { snapshotBytes: 0, foundMarkers: [] };
    const errors = [...(await readUxErrors(cdp)), ...cdp.exceptions];
    return { firstLoaded, cmdRendered, ...stats, hydrateApplied, openedThreads, priorityStorageReaders, ...heap, errors };
  });
}
export async function runE36({ assetRoot, limits = {}, forceUnmeasured = false, selectorOverride } = {}) {
  const mk = extra => [makeCheckResult({ id: "E36", target: "cache-dedupe-lazy-entry", device: "电脑", rerunCmd: RERUN_CMD, ...extra })];
  if (forceUnmeasured) return mk({ unmeasuredReasons: ["强制触发未测前置条件（forceUnmeasured=true）"], preconditions: { forceUnmeasured: true } });
  const closure = measureEntryStaticClosure(assetRoot);
  const closureIssues = [
    (!closure.exists || closure.closureBytes <= 0) && "workspace-islands.js 不存在或静态入口闭包字节数 <= 0",
    closure.findings?.length > 0 && `workspace-islands.js 静态闭包解析异常：${closure.findings[0]}`,
    closure.exists && closure.candidateComposerChunks < 1 && "/app/ 下未检出匹配 COMPOSER_CHUNK_RE 的候选编辑器分包（分包命名变更致测具失灵）",
  ].filter(Boolean);
  if (closureIssues.length > 0) return mk({ unmeasuredReasons: closureIssues, preconditions: closure });
  const exe = await findHeadlessBrowserExecutable();
  if (!exe) throw Object.assign(new Error("未检测到可用无头浏览器"), { isEnvError: true });
  const mock = await startMockHarnessServer({ assetRoot });
  mock.setState({ workspaceFiles: { ...mock.getState().workspaceFiles, "src/e36-demo.ts": "export const e36PreviewDemo = 42;\n" } });
  const browser = await launchHeadlessBrowserProcess({ executablePath: exe, prefix: "elves-e36-", windowSize: "1440,960" });
  try {
    const pv = await runPreviewPhase(browser, mock, selectorOverride);
    const mn = await runEvictionPhase(browser, mock, selectorOverride);
    const activeControlFound = mn.foundMarkers.includes(ACTIVE_CONTROL_MARKER);
    const retainedMarkers = mn.foundMarkers.filter(m => m !== ACTIVE_CONTROL_MARKER);
    const unmeasuredReasons = [
      !pv.rendered && `/file-preview.html 未渲染目标预览容器（selector=${selectorOverride || PREVIEW_SEL}）`,
      pv.rendered && !pv.timingSawEntry && "/file-preview.html Resource Timing 未采集到 /app/workspace-islands.js（测具可能失效或被清空）",
      (!mn.firstLoaded || mn.openedThreads < THREAD_IDS.length) && `主工作区未完成全部 ${THREAD_IDS.length} 个会话切换（实际 ${mn.openedThreads}）`,
      mn.firstLoaded && !mn.cmdRendered && "thread-1 未渲染 e36-cmd 命令块（TURN_MARKER 前置未落地）",
      mn.hydrateCalls < 1 && "thread-1 未触发 /api/read/hydrateOutput 补水请求",
      mn.hydrateCalls >= 1 && !mn.hydrateApplied && "thread-1 /api/read/hydrateOutput 补水响应未在切会话前落地到页面渲染态",
      mn.priorityStorageReaders < 1 && "跨页优先序 storage 事件未命中任何有效监听器（priorityStorageReaders=0）",
      mn.snapshotBytes <= 0 && "未成功采集 V8 HeapSnapshot",
      mn.snapshotBytes > 0 && !activeControlFound && "V8 HeapSnapshot 未检出当前驻留会话阳性对照标记，堆扫描测具失灵",
    ].filter(Boolean);
    const { priorityStorageReaders, errors: mnErrs, foundMarkers: _fm, ...mnInfo } = mn;
    const value = {
      entryStaticGraphBytes: closure.closureBytes,
      previewLoadedComposerChunks: pv.composerChunks.length,
      priorityStorageReaders,
      retainedEvictedThreadMarkers: retainedMarkers.length,
    };
    const limit = Object.fromEntries(Object.keys(E36_DEFAULT_LIMITS).map(k => [k.slice(4), resolveLimit(limits, k)]));
    const pvInfo = { appTotalBytes: closure.totalBytes, candidateComposerChunks: closure.candidateComposerChunks, previewRendered: pv.rendered };
    const preconditions = { ...pvInfo, timingSawEntry: pv.timingSawEntry, activeControlFound, retainedMarkers, ...mnInfo };
    const passed = Object.keys(limit).every(k => value[k] <= limit[k]);
    const errors = [...pv.errors, ...mnErrs];
    const summary = `入口静态闭包=${value.entryStaticGraphBytes}B（上限 ${limit.entryStaticGraphBytes}B），预览加载编辑器分包=${value.previewLoadedComposerChunks}，跨页storage监听读取=${priorityStorageReaders}，淘汰堆残留标记=${value.retainedEvictedThreadMarkers}`;
    return mk({ passed, errors, unmeasuredReasons, preconditions, value, limit, summary });
  } finally {
    await browser.close().catch(() => {});
    await mock.close().catch(() => {});
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const arg = k => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : null);
  let code = 2;
  try {
    const assetRoot = arg("--assets") ? path.resolve(arg("--assets")) : path.join(REPO_ROOT, "assets", "harness");
    const cliOpts = {
      assetRoot,
      limits: E36_DEFAULT_LIMITS,
      forceUnmeasured: argv.includes("--force-unmeasured"),
      selectorOverride: arg("--selector") || undefined,
    };
    const [r] = await runE36(cliOpts);
    const label = r.status === "passed" ? "通过" : r.status === "unmeasured" ? "没测到" : "不通过";
    console.log(`${r.id.padEnd(6)} ${r.target.padEnd(26)} ${r.device.padEnd(4)} ${label}  ${r.summary}`);
    if (r.status === "unmeasured" && r.unmeasuredReasons?.length) console.log(`      原因：${r.unmeasuredReasons.join("；")}`);
    if (r.errors?.length) console.log(`      页面报错：${r.errors.slice(0, 3).join(" | ")}`);
    code = r.status === "passed" ? 0 : r.status === "unmeasured" ? 2 : 1;
  } catch (err) {
    console.error(err?.stack || err);
  } finally {
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
  }
  process.exit(code);
}
