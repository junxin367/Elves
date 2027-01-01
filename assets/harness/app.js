// Elves 生产工作区引导入口（React 19 + @elves/ui + Zustand 整壳装配）：
// 仅保留宿主底层协议/外观/PWA 注入与失败重试壳；Service Worker 守卫由 /pwa.js 负责。

import { activateRemoteChannels, clearRemoteChannels, handleRemoteChannelEvent, readJsonOverWsOrFallback } from "./channels.js";
import { classifyApiPriority, runScheduledRequest } from "./core/request-scheduler.js";
import { createRemoteEventStream } from "./events-client.js";
import { createAppearanceRuntimeBridge, startAppearance } from "./features/appearance/apply.js";
import {
  desktopWindowBridge,
  getAndroidAppInfo,
  getAndroidNotificationSettings,
  installAndroidClickHapticFeedback,
  isAndroidContainer,
  openAndroidBrowser,
  openAndroidNotificationSystemSettings,
  postPlatformMessage,
  requestAndroidNotificationPermission,
  subscribeAndroidAmbientLight,
  subscribeAndroidNotificationSettings,
} from "./platform.js";
import { getPwaCacheState, retryPwaCache } from "./pwa.js";

let readCache = null;
let activeDeviceId = "";
let noticeTimer = null;
let diagnosticsPromise = null;
let diagnosticsConfigured = false;

function loadAndroidDiagnostics() {
  diagnosticsPromise ??= import("./diagnostics.js").catch(error => {
    diagnosticsPromise = null;
    throw error;
  });
  return diagnosticsPromise;
}

function ensureAndroidDiagnosticsConfigured() {
  return loadAndroidDiagnostics().then(mod => {
    if (!diagnosticsConfigured) {
      mod.configureAndroidDiagnostics({
        // 对齐基线 6072e9be6（app.js:117 & diagnostics.js:410,418,435,451）：须返回 { device: { id } } 结构，避免诊断上传与主动拉取均误判未连接。
        getSession: () => (activeDeviceId ? { device: { id: activeDeviceId } } : null),
        upload: async (requestId, bundle) => {
          const response = await fetch("/api/diagnostics", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ requestId, bundle }),
          });
          const payload = await response.json().catch(() => null);
          if (!response.ok) {
            const msg = typeof payload?.message === "string" && payload.message.trim() ? payload.message.trim() : "";
            throw new Error(msg || `诊断上传失败（HTTP ${response.status}）`);
          }
          return payload ?? {};
        },
      });
      diagnosticsConfigured = true;
    }
    return mod;
  });
}

function showFallbackNotice(message, isError = false) {
  const node = document.getElementById("notice");
  if (!node || !message) return;
  node.textContent = String(message);
  node.className = `visible${isError ? " error" : ""}`;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    node.className = "";
  }, 5000);
}

function resolveSessionWindowOptions() {
  const hasDesktopBridge = Boolean(desktopWindowBridge("open") || (!isAndroidContainer() && typeof globalThis.__ELVES_CLIENT__?.open === "function"));
  const searchParams = new URLSearchParams(location.search);
  const hashParams = new URLSearchParams(location.hash.slice(1));
  const queryThread = searchParams.get("thread")?.trim() || null;
  const hashThread = hashParams.get("thread")?.trim() || null;
  // 对齐 Tauri session_window_url（/?sessionWindow=1#thread=<id>）与 session-lifecycle-hooks.ts:615：thread 位于 hash，不能要求 query 携带 thread。
  const isSessionWindow = hasDesktopBridge && searchParams.get("sessionWindow") === "1";
  if (isSessionWindow) document.documentElement.dataset.sessionWindow = "true";
  return { isSessionWindow, initialThreadId: queryThread || hashThread };
}

function subscribeWorkspaceEvents(listener, bindStream) {
  const stream = createRemoteEventStream();
  // 工作区只认这条真实事件流的握手、心跳和断流；HTTP 鉴权成功不等于 WebSocket 已打开。
  bindStream(stream);
  let openedOnce = false;
  stream.onopen = () => {
    listener({ method: "remote/reconnected", params: { initial: !openedOnce } });
    openedOnce = true;
  };
  stream.onfluctuation = event => listener({ method: "remote/fluctuation", params: { reason: event?.reason } });
  stream.onmessage = event => {
    let payload;
    try {
      payload = typeof event?.data === "string" ? JSON.parse(event.data) : event?.data;
    } catch {
      listener({ method: "remote/resync" });
      return;
    }
    if (!payload || typeof payload.method !== "string") return;
    // 配置事件也占全局序号，窗口必须知道它已消费，不能在此吞掉下一帧的前序证据。
    handleRemoteChannelEvent(payload);
    listener(payload);
  };
  stream.onerror = event => {
    listener({ method: "remote/disconnected", params: { reason: event?.reason || "" } });
  };
  return () => stream.close();
}

// 按 6072e9be6 恢复（LP-0075）：旧位置 assets/harness/features/api.js:175-245
// 完整透传 buildError/onChannelFailure 与 dedupeKey/callerSignal，保证单通道 WS 504 语义、次通道隔离及后台 P3 升格复用。
export function createHostTransportDeps() {
  // 标注宿主调度器已接管按 dedupeKey 的在途去重，使 runtimeTransport 静态快路径直接跳过内层重复 inFlightDedupe（OPT-052）。
  const scheduleRequest = ({ path, priority, dedupeKey, signal, callerSignal, isSidePanel, run }) =>
    runScheduledRequest({
      priority: classifyApiPriority(path, { resourcePriority: priority }),
      dedupeKey,
      signal,
      callerSignal,
      isSidePanel,
      run,
    });
  scheduleRequest.ownsInFlightDedupe = runScheduledRequest.ownsInFlightDedupe === true;
  return {
    readOverWs: ({ action, payload, signal, buildError, onChannelFailure }) =>
      readJsonOverWsOrFallback({ action, payload, signal, buildError, onChannelFailure }),
    scheduleRequest,
  };
}

// 按 6072e9be6 恢复（LP-0250 / LP-0757）：旧位置 assets/harness/platform.js:531-598 & features/local-files.js:43-58
// 向工作区宿主依赖完整透传 Android 原生通知、诊断与内置浏览器桥接（含 openAndroidBrowser）。
export function createHostPlatformDeps() {
  return {
    isAndroidContainer,
    openAndroidBrowser,
    postPlatformMessage,
    subscribeAndroidAmbientLight,
    androidNotifications: {
      read: getAndroidNotificationSettings,
      requestPermission: requestAndroidNotificationPermission,
      openSystemSettings: openAndroidNotificationSystemSettings,
      subscribe: subscribeAndroidNotificationSettings,
    },
    androidDiagnostics: {
      diagnosticsVersion: async () => (await getAndroidAppInfo())?.diagnosticsVersion ?? null,
      exportDiagnostics: () => ensureAndroidDiagnosticsConfigured().then(mod => mod.exportAndroidDiagnostics()),
      sendDiagnostics: () => ensureAndroidDiagnosticsConfigured().then(mod => mod.sendAndroidDiagnostics()),
    },
  };
}

function buildHostDeps(createPromptEditor) {
  const { isSessionWindow, initialThreadId } = resolveSessionWindowOptions();
  return {
    ...createHostTransportDeps(),
    activateRemoteChannels: deviceId => {
      activeDeviceId = deviceId || "";
      activateRemoteChannels(deviceId);
      window.dispatchEvent(new Event("elves-app-ready"));
    },
    clearRemoteChannels: () => {
      activeDeviceId = "";
      clearRemoteChannels();
    },
    subscribeEvents: subscribeWorkspaceEvents,
    platform: createHostPlatformDeps(),
    pwa: {
      pwaState: getPwaCacheState,
      subscribePwaState: listener => {
        const handler = event => listener(event.detail || getPwaCacheState());
        window.addEventListener("elves-pwa-state", handler);
        return () => window.removeEventListener("elves-pwa-state", handler);
      },
      retryPwaCache: () => retryPwaCache().then(() => undefined),
    },
    appearance: createAppearanceRuntimeBridge(),
    readCache,
    isSessionWindow,
    initialThreadId,
    createPromptEditor,
  };
}

function renderBootError(root, error) {
  const main = document.createElement("main");
  main.className = "initial-loading";
  main.setAttribute("role", "alert");
  const title = document.createElement("p");
  title.className = "error-text";
  title.textContent = `工作区加载失败：${error?.message || String(error)}`;
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "ui-button ui-button--secondary ui-button--md";
  retry.textContent = "重试";
  retry.addEventListener("click", () => void bootWorkspace());
  main.append(title, retry);
  root.replaceChildren(main);
}

export async function bootWorkspaceWithDeps({ root, currentReadCache = null, loadIslands, loadRecovery, makeHostDeps, onError }) {
  try {
    const [mod, recoveryMod] = await Promise.all([loadIslands(), currentReadCache ? Promise.resolve(null) : loadRecovery()]);
    const nextCache = !currentReadCache && recoveryMod ? recoveryMod.createReadCache() : currentReadCache;
    // 在 mountWorkspaceRoot 发起 GET /api/session 前立即预打开 IndexedDB 句柄，隐藏 LevelDB 冷打开开销。
    void nextCache?.warmOpen?.();
    // 工作区挂载起由 packages/elves-ui/src/lib/deviceSurface.ts 唯一接管 :root 监听，立即注销冷启动临时监听避免双源竞写。
    disposeBootSurfaceListeners?.();
    disposeBootSurfaceListeners = null;
    mod.mountWorkspaceRoot(root, makeHostDeps(mod.createProseMirrorPromptEditor, nextCache));
    return nextCache;
  } catch (error) {
    onError?.(root, error);
    return currentReadCache;
  }
}

async function bootWorkspace() {
  const root = document.getElementById("app");
  if (!root) return;
  readCache = await bootWorkspaceWithDeps({
    root,
    currentReadCache: readCache,
    loadIslands: () => import("./app/workspace-islands.js"),
    loadRecovery: () => import("./recovery-store.js"),
    makeHostDeps: createEditor => buildHostDeps(createEditor),
    onError: renderBootError,
  });
}

let disposeBootSurfaceListeners = null;

// 用户要求（UI-045）：冷启动首帧即幂等写入 :root 的 data-host-platform 与 data-ui-surface，
// 仅在工作区挂载前作轻量预置（不盲猜 MacIntel 外接触控屏）；工作区挂载后立即注销临时监听并完全交由 deviceSurface.ts 单一真源接管。
function syncInitialBootDeviceSurface() {
  const root = typeof document !== "undefined" ? document.documentElement : null;
  if (!root?.dataset) return null;
  const nav = typeof navigator !== "undefined" ? navigator : null;
  const ua = typeof nav?.userAgent === "string" ? nav.userAgent : "";
  const android = isAndroidContainer() || Boolean(globalThis.__ELVES_ANDROID__) || root.dataset.platform === "android" || /ElvesAndroid/i.test(ua);
  const client = globalThis.__ELVES_CLIENT__;
  const desktopApp =
    !android &&
    (Boolean(desktopWindowBridge("open")) ||
      typeof client?.open === "function" ||
      typeof client?.openPreview === "function" ||
      typeof globalThis.__TAURI__?.core?.invoke === "function");
  const mobileOs = nav?.userAgentData?.mobile === true || /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(ua);
  const vw = typeof window !== "undefined" && Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : null;
  const narrow = vw !== null && vw <= 760;

  const hostPlatform = android ? "android-app" : desktopApp ? "desktop-app" : mobileOs ? "mobile-web" : "desktop-web";
  const uiSurface = android || mobileOs || (!desktopApp && narrow) ? "mobile" : "desktop";
  if (root.dataset.hostPlatform !== hostPlatform) root.dataset.hostPlatform = hostPlatform;
  if (root.dataset.uiSurface !== uiSurface) root.dataset.uiSurface = uiSurface;
  return { hostPlatform, uiSurface };
}

if (typeof window !== "undefined" && typeof document !== "undefined" && document.getElementById("app")) {
  window.addEventListener("elves-notice", event => showFallbackNotice(event.detail?.message, event.detail?.error === true));
  installAndroidClickHapticFeedback();
  syncInitialBootDeviceSurface();
  window.addEventListener("resize", syncInitialBootDeviceSurface, { passive: true });
  window.addEventListener("orientationchange", syncInitialBootDeviceSurface, { passive: true });
  disposeBootSurfaceListeners = () => {
    window.removeEventListener("resize", syncInitialBootDeviceSurface);
    window.removeEventListener("orientationchange", syncInitialBootDeviceSurface);
  };
  document.documentElement.dataset.inputModality = "pointer";
  startAppearance();
  postPlatformMessage("ready");
  if (isAndroidContainer()) {
    void ensureAndroidDiagnosticsConfigured();
  }
  void bootWorkspace();
}
