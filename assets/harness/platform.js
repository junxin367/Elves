import { isPlainObject } from "./format.js";

const messageTypes = new Set([
  "ready",
  "authenticated",
  "auth-required",
  "logged-out",
  "app-info",
  "check-app-update",
  "ambient-light-subscribe",
  "ambient-light-unsubscribe",
]);
const appInfoTimeoutMs = 3000;
// 按 fix4 G1-F（LP-0757）：将跨原生 ESM `/platform.js` 与 Vite 打包副本的状态收口至 globalThis 私有单例槽位，
// 防止通知桥监听集合与 androidAppInfo 缓存跨模块实例分裂导致重复请求 app-info 或监听泄漏。
const PLATFORM_SINGLETON_KEY = Symbol.for("elves.platform.runtimeState.v1");
function getPlatformState() {
  let state = globalThis[PLATFORM_SINGLETON_KEY];
  if (!state) {
    state = {
      androidAppInfo: null,
      androidAppInfoBridge: null,
      androidAppInfoPending: null,
      androidAppInfoPendingBridge: null,
      browserOpenPending: null,
      browserRequestSequence: 0,
      ambientLightListeners: new Set(),
      ambientLightListenerInstalled: false,
      ambientLightHandler: null,
      ambientLightTarget: null,
      notificationRequests: new Map(),
      notificationSettingsListeners: new Set(),
      notificationBridge: null,
      notificationBridgeListenerInstalled: false,
      notificationMessageHandler: null,
      notificationRequestSequence: 0,
      lastAndroidHapticAt: -Infinity,
      lastAndroidDragTickAt: -Infinity,
      androidClickHapticFeedbackInstalled: false,
      lastAndroidSystemBarsColor: "",
      lastAndroidSystemBarsBridge: null,
    };
    globalThis[PLATFORM_SINGLETON_KEY] = state;
  }
  return state;
}
const platformState = getPlatformState();
const notificationRequestTypes = new Set([
  "notification-settings-get",
  "notification-settings-set",
  "notification-permission-request",
  "notification-open-system-settings",
]);
const notificationSettingsKeys = ["enabled", "approval", "question", "completed", "failed"];
const notificationPermissions = new Set(["prompt", "granted", "denied"]);
const notificationDeliveries = new Set(["disabled", "permission-required", "connecting", "connected", "disconnected", "unsupported", "auth-required"]);
const notificationRequestTimeouts = {
  "notification-settings-get": 5000,
  "notification-settings-set": 15000,
  "notification-permission-request": 60000,
  "notification-open-system-settings": 15000,
};
const androidHapticTypes = Object.freeze({
  click: "haptic-click",
  "drag-start": "haptic-drag-start",
  "drag-tick": "haptic-drag-tick",
  "drag-end": "haptic-drag-end",
});
const androidClickableSelector = [
  "button",
  "a[href]",
  "area[href]",
  "input[type='button']",
  "input[type='submit']",
  "input[type='reset']",
  "input[type='image']",
  "input[type='file']",
  "input[type='checkbox']",
  "input[type='radio']",
  "select",
  "summary",
  "[role~='button']",
  "[role~='link']",
  "[role~='checkbox']",
  "[role~='radio']",
  "[role~='switch']",
  "[role~='menuitem']",
  "[role~='menuitemcheckbox']",
  "[role~='menuitemradio']",
  "[role~='tab']",
  "[role~='option']",
  "[role~='treeitem']",
].join(",");

function hasExactKeys(value, expected) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

function isValidNotificationSettings(value) {
  return hasExactKeys(value, notificationSettingsKeys) && notificationSettingsKeys.every(key => typeof value[key] === "boolean");
}

function notificationStatus(data, requestId = null) {
  const expected = ["type", "supported", "settings", "permission", "delivery", "message"];
  if (requestId !== null) expected.push("requestId");
  const allowed = new Set(expected);
  if (
    !isPlainObject(data) ||
    Object.keys(data).some(key => !allowed.has(key)) ||
    expected.filter(key => key !== "message").some(key => !Object.hasOwn(data, key)) ||
    data.type !== "notification-settings" ||
    (requestId !== null && data.requestId !== requestId) ||
    typeof data.supported !== "boolean" ||
    !isValidNotificationSettings(data.settings) ||
    !notificationPermissions.has(data.permission) ||
    !notificationDeliveries.has(data.delivery) ||
    (Object.hasOwn(data, "message") && (typeof data.message !== "string" || data.message.length > 200 || /[\u0000-\u001f\u007f]/.test(data.message)))
  )
    return null;
  return Object.freeze({
    supported: data.supported,
    settings: Object.freeze({ ...data.settings }),
    permission: data.permission,
    delivery: data.delivery,
    ...(Object.hasOwn(data, "message") ? { message: data.message } : {}),
  });
}

function notificationBridgeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function notificationRequestId() {
  let requestId;
  do {
    platformState.notificationRequestSequence = (platformState.notificationRequestSequence + 1) % Number.MAX_SAFE_INTEGER;
    requestId = `notification-${Date.now().toString(36)}-${platformState.notificationRequestSequence.toString(36)}`;
  } while (platformState.notificationRequests.has(requestId));
  return requestId;
}

function stopNotificationBridgeListenerIfIdle() {
  if (platformState.notificationRequests.size || platformState.notificationSettingsListeners.size || !platformState.notificationBridgeListenerInstalled) return;
  try {
    platformState.notificationBridge.removeEventListener("message", platformState.notificationMessageHandler || onNotificationBridgeMessage);
  } catch {}
  platformState.notificationBridge = null;
  platformState.notificationBridgeListenerInstalled = false;
  platformState.notificationMessageHandler = null;
}

function finishNotificationRequest(requestId, result, error = null) {
  const pending = platformState.notificationRequests.get(requestId);
  if (!pending) return;
  platformState.notificationRequests.delete(requestId);
  clearTimeout(pending.timeout);
  stopNotificationBridgeListenerIfIdle();
  if (error) pending.reject(error);
  else pending.resolve(result);
}

function onNotificationBridgeMessage(event) {
  if (typeof event?.data !== "string" || event.data.length > 4096) return;
  let data;
  try {
    data = JSON.parse(event.data);
  } catch {
    return;
  }
  if (!isPlainObject(data)) return;

  if (data.type === "notification-settings-changed") {
    const status = notificationStatus({ ...data, type: "notification-settings" });
    if (!status || Object.hasOwn(data, "requestId")) return;
    for (const listener of platformState.notificationSettingsListeners) {
      try {
        listener(status);
      } catch {}
    }
    return;
  }

  if (data.type !== "notification-settings" || typeof data.requestId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(data.requestId)) return;
  const pending = platformState.notificationRequests.get(data.requestId);
  if (!pending) return;

  if (Object.hasOwn(data, "error")) {
    if (!hasExactKeys(data, ["type", "requestId", "error"]) || typeof data.error !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(data.error)) return;
    finishNotificationRequest(data.requestId, null, notificationBridgeError(data.error, "Android 通知设置操作失败，请重试。"));
    return;
  }
  const status = notificationStatus(data, data.requestId);
  if (status) finishNotificationRequest(data.requestId, status);
}

function ensureNotificationBridgeListener() {
  if (!isAndroidContainer()) return false;
  const bridge = globalThis.ElvesAndroid;
  if (typeof bridge.addEventListener !== "function" || typeof bridge.removeEventListener !== "function") return false;
  if (platformState.notificationBridgeListenerInstalled && platformState.notificationBridge === bridge) return true;
  if (platformState.notificationBridgeListenerInstalled) {
    try {
      platformState.notificationBridge.removeEventListener("message", platformState.notificationMessageHandler || onNotificationBridgeMessage);
    } catch {}
  }
  platformState.notificationBridge = bridge;
  platformState.notificationMessageHandler = onNotificationBridgeMessage;
  try {
    bridge.addEventListener("message", onNotificationBridgeMessage);
    platformState.notificationBridgeListenerInstalled = true;
    return true;
  } catch {
    platformState.notificationBridge = null;
    platformState.notificationBridgeListenerInstalled = false;
    platformState.notificationMessageHandler = null;
    return false;
  }
}

function requestAndroidNotificationBridge(type, fields = {}) {
  if (!isAndroidContainer()) return Promise.resolve(null);
  if (!notificationRequestTypes.has(type)) return Promise.reject(notificationBridgeError("invalid-request", "不支持此通知设置操作。"));
  if (!ensureNotificationBridgeListener()) return Promise.reject(notificationBridgeError("unsupported", "当前 Android App 版本不支持通知设置，请更新 App。"));

  const requestId = notificationRequestId();
  const payload = { type, requestId, ...fields };
  const serialized = JSON.stringify(payload);
  if (serialized.length > 4096) return Promise.reject(notificationBridgeError("invalid-request", "通知设置请求内容无效。"));

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => finishNotificationRequest(requestId, null, notificationBridgeError("timeout", "当前 Android App 未响应通知设置，请更新 App 后重试。")),
      notificationRequestTimeouts[type],
    );
    platformState.notificationRequests.set(requestId, { resolve, reject, timeout });
    try {
      const result = globalThis.ElvesAndroid.postMessage(serialized);
      if (result === false)
        finishNotificationRequest(requestId, null, notificationBridgeError("unsupported", "当前 Android App 版本不支持通知设置，请更新 App。"));
    } catch {
      finishNotificationRequest(requestId, null, notificationBridgeError("bridge-failed", "无法连接 Android 通知设置，请重试。"));
    }
  });
}

export function isAndroidContainer() {
  return typeof globalThis.ElvesAndroid?.postMessage === "function";
}

export function desktopWindowBridge(method) {
  const bridge = globalThis.__ELVES_CLIENT__;
  // 用户要求远程会话不打开独立窗口；网页地址、PC 屏幕尺寸和 Android 容器都不代表本机原生窗口能力。
  return !isAndroidContainer() && typeof globalThis.__TAURI__?.core?.invoke === "function" && typeof bridge?.[method] === "function" ? bridge : null;
}

export function performAndroidHapticFeedback(kind) {
  if (typeof kind !== "string" || !Object.hasOwn(androidHapticTypes, kind)) return false;
  const type = androidHapticTypes[kind];
  try {
    const bridge = globalThis.ElvesAndroid;
    if (typeof bridge?.postMessage !== "function" || typeof document === "undefined" || document.visibilityState !== "visible") return false;
    const now = globalThis.performance.now();
    if (!Number.isFinite(now) || now - platformState.lastAndroidHapticAt < 50 || (kind === "drag-tick" && now - platformState.lastAndroidDragTickAt < 80))
      return false;
    bridge.postMessage(JSON.stringify({ type }));
    platformState.lastAndroidHapticAt = now;
    if (kind === "drag-tick") platformState.lastAndroidDragTickAt = now;
    return true;
  } catch {
    return false;
  }
}

function onAndroidClickableClick(event) {
  try {
    if (event.isTrusted !== true || (event.button !== 0 && event.detail !== 0)) return;
    const target = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
    if (!target || typeof target.closest !== "function" || target.closest(".queued-drag-handle")) return;
    const control = target.closest(androidClickableSelector);
    if (!control || control.disabled === true || control.hasAttribute("disabled") || control.matches(":disabled")) return;
    for (let ancestor = control; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor.getAttribute("aria-disabled") === "true" || ancestor.inert === true || ancestor.hasAttribute("inert")) return;
    }
    performAndroidHapticFeedback("click");
  } catch {}
}

export function installAndroidClickHapticFeedback() {
  if (platformState.androidClickHapticFeedbackInstalled || typeof document === "undefined" || typeof document.addEventListener !== "function") return false;
  try {
    if (!isAndroidContainer()) return false;
    document.addEventListener("click", onAndroidClickableClick, true);
    platformState.androidClickHapticFeedbackInstalled = true;
    return true;
  } catch {
    return false;
  }
}

export function postPlatformMessage(type) {
  if (!messageTypes.has(type) || !isAndroidContainer()) return false;
  try {
    globalThis.ElvesAndroid.postMessage(JSON.stringify({ type }));
    return true;
  } catch {
    return false;
  }
}

export function syncAndroidSystemBars(background, options = null) {
  // 用户要求 Android 主程序顶部状态栏与底部导航栏全屏透明沉浸，使背景图片与透明度延伸至系统栏后方，
  // 并在原生支持 v2 协议时按顶/底混合后实际亮度分别同步深浅色图标（旧版 APK 仍兼容仅发 background 字段；内置浏览器保持实色）。
  if (!isAndroidContainer() || typeof background !== "string") return false;
  const color = background.trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(color)) return false;
  const supportsV2 = globalThis.__ELVES_ANDROID_SYSTEM_BARS_V2__ === true || (platformState.androidAppInfo?.systemBarsVersion ?? 0) >= 2;
  const payload = { type: "system-bars", background: color };
  if (supportsV2 && options && typeof options === "object") {
    if (typeof options.statusBarLight === "boolean") payload.statusBarLight = options.statusBarLight;
    if (typeof options.navigationBarLight === "boolean") payload.navigationBarLight = options.navigationBarLight;
  }
  const signature = JSON.stringify(payload);
  const bridge = globalThis.ElvesAndroid;
  if (platformState.lastAndroidSystemBarsColor === signature && platformState.lastAndroidSystemBarsBridge === bridge) return true;
  try {
    bridge.postMessage(signature);
    platformState.lastAndroidSystemBarsColor = signature;
    platformState.lastAndroidSystemBarsBridge = bridge;
    return true;
  } catch {
    return false;
  }
}

function onAmbientLight(event) {
  const detail = event?.detail;
  if (!isPlainObject(detail) || detail.type !== "ambient-light" || typeof detail.supported !== "boolean") return;
  const lux = detail.supported && Number.isFinite(detail.lux) && detail.lux >= 0 ? detail.lux : null;
  if (detail.supported && lux === null) return;
  // 原生新版本可附真实采样年龄；旧版本缺失时保持未知，不影响原有光照选择。
  const sampleAgeMs = Number.isSafeInteger(detail.sampleAgeMs) && detail.sampleAgeMs >= 0 ? detail.sampleAgeMs : null;
  const status = Object.freeze({ supported: detail.supported, lux, sampleAgeMs });
  for (const listener of platformState.ambientLightListeners) {
    try {
      listener(status);
    } catch {}
  }
}
export function subscribeAndroidAmbientLight(listener) {
  if (typeof listener !== "function") throw new TypeError("listener 必须是函数。");
  if (!isAndroidContainer()) return () => {};
  const addTarget = globalThis.addEventListener;
  if (platformState.ambientLightListenerInstalled && platformState.ambientLightTarget !== addTarget) {
    platformState.ambientLightListeners.clear();
    platformState.ambientLightListenerInstalled = false;
    platformState.ambientLightHandler = null;
    platformState.ambientLightTarget = null;
  }
  platformState.ambientLightListeners.add(listener);
  if (!platformState.ambientLightListenerInstalled) {
    platformState.ambientLightHandler = onAmbientLight;
    platformState.ambientLightTarget = addTarget;
    globalThis.addEventListener("elves-ambient-light", onAmbientLight);
    platformState.ambientLightListenerInstalled = true;
  }
  if (!postPlatformMessage("ambient-light-subscribe")) {
    platformState.ambientLightListeners.delete(listener);
    if (!platformState.ambientLightListeners.size && platformState.ambientLightListenerInstalled) {
      globalThis.removeEventListener("elves-ambient-light", platformState.ambientLightHandler || onAmbientLight);
      platformState.ambientLightListenerInstalled = false;
      platformState.ambientLightHandler = null;
      platformState.ambientLightTarget = null;
    }
    return () => {};
  }
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    platformState.ambientLightListeners.delete(listener);
    if (platformState.ambientLightListeners.size) return;
    if (platformState.ambientLightListenerInstalled) {
      globalThis.removeEventListener("elves-ambient-light", platformState.ambientLightHandler || onAmbientLight);
      platformState.ambientLightListenerInstalled = false;
      platformState.ambientLightHandler = null;
      platformState.ambientLightTarget = null;
    }
    postPlatformMessage("ambient-light-unsubscribe");
  };
}
export function getAndroidAppInfo() {
  if (!isAndroidContainer()) return Promise.resolve(null);
  const bridge = globalThis.ElvesAndroid;
  if (platformState.androidAppInfo && platformState.androidAppInfoBridge === bridge) return Promise.resolve(platformState.androidAppInfo);
  if (platformState.androidAppInfoPending && platformState.androidAppInfoPendingBridge === bridge) return platformState.androidAppInfoPending;

  if (typeof bridge.addEventListener !== "function" || typeof bridge.removeEventListener !== "function") {
    return Promise.resolve(null);
  }

  let resolvePending;
  let settled = false;
  let timeout;
  const pending = new Promise(resolve => {
    resolvePending = resolve;
  });
  platformState.androidAppInfoPending = pending;
  platformState.androidAppInfoPendingBridge = bridge;
  const finish = info => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    try {
      bridge.removeEventListener("message", onMessage);
    } catch {}
    if (platformState.androidAppInfoPending === pending) {
      platformState.androidAppInfoPending = null;
      platformState.androidAppInfoPendingBridge = null;
    }
    if (info) {
      platformState.androidAppInfo = info;
      platformState.androidAppInfoBridge = bridge;
    }
    resolvePending(info);
  };
  const onMessage = event => {
    let data;
    try {
      data = JSON.parse(event?.data);
    } catch {
      return;
    }
    if (!data || typeof data !== "object" || data.type !== "app-info") return;
    const versionName = typeof data.versionName === "string" ? data.versionName.trim() : "";
    if (
      !versionName ||
      versionName.length > 64 ||
      /[\u0000-\u001f\u007f]/.test(versionName) ||
      !Number.isSafeInteger(data.versionCode) ||
      data.versionCode < 1 ||
      typeof data.updateSupported !== "boolean"
    ) {
      finish(null);
      return;
    }
    finish({
      versionName,
      versionCode: data.versionCode,
      updateSupported: data.updateSupported,
      requestRoutingVersion: data.requestRoutingVersion === 2 ? 2 : 1,
      diagnosticsVersion: data.diagnosticsVersion === 1 ? 1 : 0,
      browserVersion: data.browserVersion === 1 ? 1 : 0,
      systemBarsVersion: Number.isSafeInteger(data.systemBarsVersion) && data.systemBarsVersion >= 2 ? data.systemBarsVersion : 1,
    });
  };

  try {
    bridge.addEventListener("message", onMessage);
  } catch {
    finish(null);
    return pending;
  }
  timeout = setTimeout(() => finish(null), appInfoTimeoutMs);
  if (!postPlatformMessage("app-info")) finish(null);
  return pending;
}

let inFlightAndroidNotificationSettingsRead = null;

// 按 6072e9be6 恢复（LP-0434）：在途 notification-settings-get 共享单飞 Promise，避免冷启动同步与进入通知事件页并发发出重复读请求。
export function getAndroidNotificationSettings() {
  if (inFlightAndroidNotificationSettingsRead) return inFlightAndroidNotificationSettingsRead;
  const pending = Promise.resolve(requestAndroidNotificationBridge("notification-settings-get")).finally(() => {
    if (inFlightAndroidNotificationSettingsRead === pending) {
      inFlightAndroidNotificationSettingsRead = null;
    }
  });
  inFlightAndroidNotificationSettingsRead = pending;
  return pending;
}

function parseHexRgb(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex || "")) return null;
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

function isLightHex(hex) {
  const rgb = parseHexRgb(hex);
  return !rgb || rgb[0] * 299 + rgb[1] * 587 + rgb[2] * 114 > 128000;
}

function parseColorRgba(value) {
  const color = String(value || "")
    .trim()
    .toLowerCase();
  if (!color) return null;
  if (color === "transparent") return [0, 0, 0, 0];
  if (/^#[0-9a-f]{3}$/.test(color)) {
    return [parseInt(color[1] + color[1], 16), parseInt(color[2] + color[2], 16), parseInt(color[3] + color[3], 16), 1];
  }
  if (/^#[0-9a-f]{4}$/.test(color)) {
    return [parseInt(color[1] + color[1], 16), parseInt(color[2] + color[2], 16), parseInt(color[3] + color[3], 16), parseInt(color[4] + color[4], 16) / 255];
  }
  if (/^#[0-9a-f]{6}$/.test(color)) {
    return [parseInt(color.slice(1, 3), 16), parseInt(color.slice(3, 5), 16), parseInt(color.slice(5, 7), 16), 1];
  }
  if (/^#[0-9a-f]{8}$/.test(color)) {
    return [parseInt(color.slice(1, 3), 16), parseInt(color.slice(3, 5), 16), parseInt(color.slice(5, 7), 16), parseInt(color.slice(7, 9), 16) / 255];
  }
  // 严格匹配 CSS 数值（拒绝孤点 "." 等无效字面量），同时支持小数、百分比通道与科学计数法。
  const num = "[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:e[+-]?\\d+)?";
  const commaPattern = new RegExp(`^rgba?\\(\\s*(${num})(%?)\\s*,\\s*(${num})(%?)\\s*,\\s*(${num})(%?)(?:\\s*,\\s*(${num})(%?))?\\s*\\)$`);
  const spacePattern = new RegExp(`^rgba?\\(\\s*(${num})(%?)\\s+(${num})(%?)\\s+(${num})(%?)(?:\\s*\\/\\s*(${num})(%?))?\\s*\\)$`);
  const match = color.match(commaPattern) || color.match(spacePattern);
  if (!match) return null;
  const channels = [0, 1, 2].map(index => {
    const raw = Number(match[1 + index * 2]);
    if (!Number.isFinite(raw)) return NaN;
    const scaled = match[2 + index * 2] === "%" ? raw * 2.55 : raw;
    return Math.max(0, Math.min(255, scaled));
  });
  if (channels.some(channel => !Number.isFinite(channel))) return null;
  const rawAlpha = match[7] === undefined ? 1 : Number(match[7]) / (match[8] === "%" ? 100 : 1);
  if (!Number.isFinite(rawAlpha)) return null;
  return [channels[0], channels[1], channels[2], Math.max(0, Math.min(1, rawAlpha))];
}

function browserHexColor(value, backgroundHex = "") {
  const rgba = parseColorRgba(value);
  if (!rgba) return "";
  const [r, g, b, alpha] = rgba;
  // 主题派生色（如 --muted、--line）可能采用 rgba(...)、#rrggbbaa 或 transparent；
  // 传入 Android 原生前按背景色预乘合成为不透明 #rrggbb，避免直接丢弃透明度通道导致分割线、边框与次要文字失真。
  const bg = alpha < 1 ? parseHexRgb(backgroundHex) : null;
  if (alpha < 1 && !bg) return "";
  return (
    "#" +
    [r, g, b]
      .map((channel, index) => {
        const blended = bg ? channel * alpha + bg[index] * (1 - alpha) : channel;
        return Math.max(0, Math.min(255, Math.round(blended)))
          .toString(16)
          .padStart(2, "0");
      })
      .join("")
  );
}

function browserAppearance() {
  const lightDefaults = {
    background: "#ffffff",
    foreground: "#1f1f1f",
    muted: "#717171",
    line: "#e8e8e8",
    surface: "#f9f9f9",
    accent: "#171717",
  };
  const darkDefaults = {
    background: "#1c1c1c",
    foreground: "#e5e5e5",
    muted: "#9a9a9a",
    line: "#333333",
    surface: "#242424",
    accent: "#4da3ff",
  };
  const style = typeof document !== "undefined" && typeof getComputedStyle === "function" ? getComputedStyle(document.body || document.documentElement) : null;
  const background = browserHexColor(style?.getPropertyValue("--bg")) || lightDefaults.background;
  const defaults = isLightHex(background) ? lightDefaults : darkDefaults;
  const colors = { background };
  for (const [name, property] of Object.entries({
    foreground: "--text",
    muted: "--muted",
    line: "--line",
    surface: "--side",
    accent: "--accent",
  })) {
    colors[name] = browserHexColor(style?.getPropertyValue(property), background) || defaults[name];
  }
  return { colors, fontSize: Math.max(12, Math.min(24, parseFloat(style?.fontSize) || 14)) };
}

export function openAndroidBrowser(initialUrl = "", { threadId = "" } = {}) {
  if (!isAndroidContainer()) return Promise.reject(new Error("请在 Android App 中使用浏览器。"));
  if (platformState.browserOpenPending) return platformState.browserOpenPending;
  const pending = (async () => {
    const info = await getAndroidAppInfo();
    if (info?.browserVersion !== 1) throw new Error("当前 App 不支持浏览器，请更新 Android App 后重试。");
    let targetUrl = "";
    const normalizedThreadId = typeof threadId === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(threadId.trim()) ? threadId.trim() : "";
    if (initialUrl) {
      try {
        const parsed = new URL(initialUrl, location.href);
        if (
          parsed.origin !== location.origin ||
          !parsed.pathname.startsWith("/api/workspace/view/") ||
          parsed.pathname.split("/").some(part => part === "." || part === "..") ||
          parsed.search ||
          parsed.username ||
          parsed.password
        ) {
          throw new Error("本地文件地址无效");
        }
        targetUrl = parsed.href;
      } catch (error) {
        throw error instanceof Error ? error : new Error("本地文件地址无效");
      }
    }
    const bridge = globalThis.ElvesAndroid;
    if (typeof bridge?.addEventListener !== "function" || typeof bridge?.removeEventListener !== "function")
      throw new Error("无法连接 Android 浏览器，请重新打开 App。");
    const requestId = `browser-${Date.now().toString(36)}-${++platformState.browserRequestSequence}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          bridge.removeEventListener("message", receive);
        } catch {}
        error ? reject(error) : resolve();
      };
      const receive = event => {
        if (typeof event?.data !== "string" || event.data.length > 2048) return;
        let value;
        try {
          value = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!isPlainObject(value) || value.type !== "browser-open-result" || value.requestId !== requestId || typeof value.ok !== "boolean") return;
        finish(value.ok ? null : new Error(typeof value.message === "string" && value.message.length <= 256 ? value.message : "无法打开浏览器，请重试。"));
      };
      const timer = setTimeout(() => finish(new Error("Android 浏览器未响应，请更新 App 后重试。")), 10000);
      try {
        bridge.addEventListener("message", receive);
        // 仅在无 initialUrl 时附带当前会话 threadId（有 initialUrl 时路由本身已含 threadId，且保持总键数 <= 5 以兼容旧版 Android App）。
        const message = {
          type: "browser-open",
          requestId,
          ...browserAppearance(),
          ...(targetUrl ? { initialUrl: targetUrl } : normalizedThreadId ? { threadId: normalizedThreadId } : {}),
        };
        if (bridge.postMessage(JSON.stringify(message)) === false) finish(new Error("当前 Android App 无法打开浏览器，请更新后重试。"));
      } catch {
        finish(new Error("无法打开 Android 浏览器，请重试。"));
      }
    });
  })().finally(() => {
    if (platformState.browserOpenPending === pending) platformState.browserOpenPending = null;
  });
  platformState.browserOpenPending = pending;
  return pending;
}

export function setAndroidNotificationSettings(settings) {
  if (!isAndroidContainer()) return Promise.resolve(null);
  if (!isValidNotificationSettings(settings)) return Promise.reject(notificationBridgeError("invalid-settings", "通知设置格式无效。"));
  return requestAndroidNotificationBridge("notification-settings-set", {
    settings: Object.fromEntries(notificationSettingsKeys.map(key => [key, key === "failed" ? false : settings[key]])),
  });
}

export function requestAndroidNotificationPermission() {
  return requestAndroidNotificationBridge("notification-permission-request");
}

export function openAndroidNotificationSystemSettings() {
  return requestAndroidNotificationBridge("notification-open-system-settings");
}

export function subscribeAndroidNotificationSettings(listener) {
  if (typeof listener !== "function") throw new TypeError("listener 必须是函数。");
  if (!isAndroidContainer() || !ensureNotificationBridgeListener()) return () => {};
  platformState.notificationSettingsListeners.add(listener);
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    platformState.notificationSettingsListeners.delete(listener);
    stopNotificationBridgeListenerIfIdle();
  };
}
