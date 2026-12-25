import { getAndroidAppInfo, isAndroidContainer } from "./platform.js";
import { diagnosticLocation, newDiagnosticRequestId, recordDiagnostic, traceDiagnosticRequest } from "./diagnostics.js";

let deviceId = null;
let generation = 0;
let discoveryTimer = null;
let discoveryPending = null;
let discoveryAgain = false;
let lastDiscoveryAt = 0;
const SINGLE_CHANNEL_DISCOVERY_INTERVAL_MS = 300000;
const CHANNEL_EXPIRY_REFRESH_MARGIN_MS = 180000;
let configuration = null;
let latestConfigurationVersion = null;
let channelMeasurements = [];
let measurementSignature = "";
let routeRequestSequence = 0;
const listeners = new Set();
const latencyObservations = new Set();
const connectionProbes = new Map();
const routeHealth = new Map();
const readRouteTimeout = 8000;
const probeInterval = 15000,
  maximumProbeBackoff = 60000;
const primaryOrigin = () => globalThis.location.origin;
const messageActions = new Set(["send", "create", "setGoal"]);
const mediaPath =
  /^\/api\/(?:images\/[A-Za-z0-9_-]{20,128}(?:\/thumbnail)?|videos\/[a-f0-9]{64}(?:\/poster)?|input-files\/[0-9a-f-]{36}\/(?:[0-9]|1[0-5])\/(?:image(?:\/thumbnail)?|video(?:\/poster)?))$/;
// 工作区只读端点单一真源表：集中维护路径、Read-Over-WS 动作名、超时与次通道资格，
// 供 channels.js（HTTP/WS 白名单）与 features/api.js（超时/非写操作判定/WS 复用）共同消费，
// 并由测试校验与后端 lib.rs / channels.rs / dev-harness.mjs 1:1 同步。
export const WORKSPACE_READ_ENDPOINTS = Object.freeze([
  Object.freeze({ path: "/api/workspace/context", wsAction: "workspace/context", timeoutMs: 45000, secondaryAllowed: true }),
  Object.freeze({ path: "/api/workspace/changes", wsAction: "workspace/changes", timeoutMs: 0, secondaryAllowed: true }),
  Object.freeze({ path: "/api/workspace/change", wsAction: "workspace/change", timeoutMs: 0, secondaryAllowed: true }),
  Object.freeze({ path: "/api/workspace/files", wsAction: "workspace/files", timeoutMs: 0, secondaryAllowed: true }),
  Object.freeze({ path: "/api/workspace/file", wsAction: "workspace/file", timeoutMs: 0, secondaryAllowed: true }),
  Object.freeze({ path: "/api/workspace/preview", wsAction: "workspace/preview", timeoutMs: 0, secondaryAllowed: true }),
  Object.freeze({
    path: "/api/workspace/file-capabilities",
    wsAction: "workspace/file-capabilities",
    timeoutMs: 45000,
    secondaryAllowed: true,
  }),
  Object.freeze({ path: "/api/workspace/paths-exist", wsAction: "workspace/paths-exist", timeoutMs: 20000, secondaryAllowed: true }),
  Object.freeze({ path: "/api/workspace/mention-search", wsAction: "workspace/mention-search", timeoutMs: 12000, secondaryAllowed: true }),
  // 本机桌面专属接口：保留在只读端点表中供桌面端 Read-Over-WS 与 45s 超时复用，但不允许走远程次通道（P0-4）。
  Object.freeze({
    path: "/api/workspace/open-in-targets",
    wsAction: "workspace/open-in-targets",
    timeoutMs: 45000,
    secondaryAllowed: false,
  }),
]);
export const WORKSPACE_READ_ENDPOINT_BY_PATH = new Map(WORKSPACE_READ_ENDPOINTS.map(entry => [entry.path, entry]));

// ARCH-R22：集中识别浏览器 fetch 网络失败（TypeError），供各模块统一复用；
// 不改变 channels.js 抛出的原始错误类型（connection-state.js、login.js 仍依赖 TypeError）。
export function isNetworkFailure(error) {
  return error instanceof TypeError;
}
let fullRequestRouting = !isAndroidContainer();
if (!fullRequestRouting)
  void getAndroidAppInfo().then(info => {
    fullRequestRouting = info?.requestRoutingVersion === 2;
    changed();
  });

export function prepareRemoteTunnelAccess() {
  if (!globalThis.document || globalThis.location?.protocol !== "https:" || !globalThis.location.hostname.endsWith(".shares.zrok.io")) return;
  try {
    if (document.cookie.split(";").some(value => value.trim() === "zrok_interstitial=1")) return;
    // <img> 无法添加跳过提示页的请求头；Android 内置页面也不会先打开该提示页。
    document.cookie = "zrok_interstitial=1; Path=/; Max-Age=604800; Secure; SameSite=Strict";
  } catch {
    /* Cookie 不可用时，保留原有登录和图片失败处理。 */
  }
}
prepareRemoteTunnelAccess();

function validOrigin(value) {
  try {
    const url = new URL(value);
    return (
      url.origin === value &&
      !url.username &&
      !url.password &&
      ((value === primaryOrigin() && ["http:", "https:"].includes(url.protocol)) ||
        (url.protocol === "https:" &&
          !url.port &&
          /\.(?:shares\.zrok\.io|ngrok-free\.app|ngrok-free\.dev|ngrok\.app|ngrok\.dev|ngrok\.io)$/.test(url.hostname)))
    );
  } catch {
    return false;
  }
}

function changed() {
  for (const listener of listeners) listener();
}

export function clearRemoteChannels() {
  ++generation;
  deviceId = null;
  configuration = null;
  latestConfigurationVersion = null;
  channelMeasurements = [];
  measurementSignature = "";
  discoveryPending = null;
  discoveryAgain = false;
  lastDiscoveryAt = 0;
  clearInterval(discoveryTimer);
  discoveryTimer = null;
  routeHealth.clear();
  for (const abort of latencyObservations) abort();
  changed();
}

const routeKey = route => JSON.stringify([generation, route.origin, route.token]);
function health(route) {
  if (!routeHealth.has(route.origin))
    routeHealth.set(route.origin, {
      failures: 0,
      retryAt: 0,
      retryAfterUntil: 0,
      probeAt: 0,
      measurement: null,
      version: 0,
    });
  return routeHealth.get(route.origin);
}
function retryDelay(response) {
  const value = response?.headers.get("Retry-After")?.trim();
  if (!value) return 0;
  const milliseconds = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(milliseconds) ? Math.max(0, Math.min(milliseconds, 2147483647)) : 0;
}
function failedRoute(route, response, sequence) {
  const state = health(route);
  const before = state.failures === 0 && state.retryAt <= Date.now();
  const delay = retryDelay(response);
  if (response?.status === 429 || delay > 0) state.retryAfterUntil = Math.max(state.retryAfterUntil, Date.now() + Math.max(probeInterval, delay));
  if (sequence < state.version) {
    state.retryAt = Math.max(state.retryAt, state.retryAfterUntil);
    if (state.retryAt > Date.now()) state.measurement = { status: "unavailable" };
    if (before && state.retryAt > Date.now()) changed();
    return false;
  }
  state.version = sequence;
  state.measurement = { status: "unavailable" };
  state.failures++;
  state.retryAt = Math.max(
    state.retryAt,
    state.retryAfterUntil,
    Date.now() + Math.max(delay, Math.min(maximumProbeBackoff, probeInterval * 2 ** Math.min(state.failures - 1, 2))),
  );
  if (before) changed();
  return true;
}
function healthyRoute(route, sequence) {
  const state = health(route);
  const before = state.failures === 0 && state.retryAt <= Date.now();
  if (sequence < state.version) return false;
  state.version = sequence;
  state.failures = 0;
  state.retryAt = state.retryAfterUntil > Date.now() ? state.retryAfterUntil : 0;
  if (state.measurement?.status === "unavailable" && !state.retryAt) state.measurement = null;
  if (before !== state.retryAt <= Date.now()) changed();
  return true;
}

function routes() {
  const primary = { origin: primaryOrigin(), token: null };
  if (!configuration || configuration.secondaryEnabled === false || configuration.expiresAtMs <= Date.now()) return [primary];
  return [
    primary,
    ...configuration.origins
      .filter(origin => origin !== primary.origin)
      .slice(0, 1)
      .map(origin => ({ origin, token: configuration.token })),
  ];
}

export function remoteChannelRoutes() {
  return routes().map(({ origin }) => {
    const host = new URL(origin).hostname;
    const name =
      configuration?.primaryProvider === "frp" && configuration.primaryOrigin === origin
        ? "FRP"
        : host.endsWith(".shares.zrok.io")
          ? "zrok"
          : /\.(?:ngrok-free\.app|ngrok-free\.dev|ngrok\.app|ngrok\.dev|ngrok\.io)$/.test(host)
            ? "ngrok"
            : host;
    return { origin, name };
  });
}

export function setRemoteChannelMeasurements(values) {
  const next = (Array.isArray(values) ? values : [])
    .filter(value => typeof value?.origin === "string" && ["ready", "unknown", "unavailable"].includes(value.status))
    .map(({ origin, status, milliseconds }) => ({ origin, status, milliseconds }));
  const signature = JSON.stringify(next);
  if (signature === measurementSignature) return;
  measurementSignature = signature;
  channelMeasurements = next;
  for (const value of next)
    recordDiagnostic("channel.measurement", {
      ...diagnosticLocation(value.origin),
      phase: value.status === "ready" ? "ready" : value.status === "unavailable" ? "failure" : "pending",
      durationMs: value.milliseconds,
    });
  changed();
}

function orderedRoutes(candidates = routes(), measurements = channelMeasurements, { allowCooldownProbe = false } = {}) {
  return candidates
    .map((route, index) => ({ ...route, index, measurement: measurements.find(value => value.origin === route.origin) }))
    .filter(route =>
      allowCooldownProbe
        ? health(route).retryAt <= Date.now()
        : route.measurement?.status !== "unavailable" && health(route).failures === 0 && health(route).retryAt <= Date.now(),
    )
    .sort((left, right) => {
      const latency = route =>
        route.measurement?.status === "ready" && Number.isFinite(route.measurement.milliseconds) && route.measurement.milliseconds >= 0
          ? route.measurement.milliseconds
          : Infinity;
      return latency(left) - latency(right) || left.index - right.index;
    });
}

// 与后端 crates/elves-harness/src/channels.rs::request_path 保持一致：
// 次通道凭证未放行的设置路径与本机专属路径必须始终走主通道 HTTP，禁止命中次通道触发 403 或 CORS 误标脏。
const SECONDARY_UNSUPPORTED_PATHS = new Set(["/api/settings/permissions", "/api/settings/claude-recap", "/api/settings/instance-api"]);

function supportsRequest(route, path, method) {
  const pathname = path.split("?")[0];
  if (["/api/connect", "/api/login-status"].includes(pathname)) return !route.token;
  if (!route.token) return true;
  if (
    SECONDARY_UNSUPPORTED_PATHS.has(pathname) ||
    pathname.startsWith("/api/desktop/") ||
    (pathname === "/api/settings/conversation-naming" && method !== "GET") ||
    (pathname === "/api/settings/prompt-optimization" && method !== "GET")
  ) {
    return false;
  }
  if (fullRequestRouting && configuration?.requestRoutingVersion === 2) return true;
  if (method === "GET")
    return (
      ["/api/session", "/api/channels", "/api/channel-events", "/api/events", "/api/events/ws"].includes(pathname) || pathname.startsWith("/api/receipts/")
    );
  if (path.startsWith("/api/read/")) return true;
  return configuration?.sendActions?.includes(path.slice("/api/action/".length)) === true;
}

// 媒体元素不能设置 Authorization；独立只读凭证仅可用于受限的媒体读取地址。
export function remoteMediaCandidates(path) {
  if (!mediaPath.test(path)) return [];
  return orderedRoutes(routes().filter(route => supportsRequest(route, path, "GET"))).flatMap(route => {
    if (!route.token) return [path];
    if (!/^[a-f0-9]{64}$/.test(configuration?.mediaToken || "")) return [];
    const url = new URL(path, route.origin);
    url.searchParams.set("channel_token", configuration.mediaToken);
    return [url.href];
  });
}

export function remoteMediaUrl(path) {
  return mediaPath.test(path) ? remoteMediaCandidates(path)[0] || "" : path;
}

export function validateRemoteReceipt(value, requestId) {
  if (
    !value ||
    Array.isArray(value) ||
    value.requestId !== requestId ||
    !["pending", "completed", "failed", "unknown"].includes(value.state) ||
    (value.state === "completed" && value.result?.ok !== true)
  )
    throw Object.assign(new Error("消息回执无效或与原请求不一致，请核对送达状态，勿重复发送。"), {
      responseReadFailed: true,
      outcomeUnknown: true,
    });
  return value;
}

export async function requestRemote(path, options, consume, measurements = channelMeasurements, onUnavailable = null) {
  prepareRemoteTunnelAccess();
  const action = path.startsWith("/api/action/");
  const headers = new Headers(options.headers);
  const notSubmitted = message => Object.assign(new Error(message), { notSubmitted: true, outcomeUnknown: false });
  const target = new URL(path, primaryOrigin());
  if (
    !path.startsWith("/api/") ||
    target.origin !== primaryOrigin() ||
    target.hash ||
    target.pathname !== path.split("?")[0] ||
    !target.pathname.startsWith("/api/")
  )
    throw notSubmitted("请求地址无效，操作未提交。");
  if (action && (options.method !== "POST" || !/^[a-zA-Z0-9-]{1,100}$/.test(headers.get("Idempotency-Key") || "")))
    throw notSubmitted("请求参数无效，操作未提交。");
  if (options.signal?.aborted) throw notSubmitted("请求已取消，操作未提交。");
  const { recoveryProbe = false, ...fetchOptions } = options;
  const pathname = target.pathname;
  const read =
    (options.method === "GET" &&
      ([
        "/api/session",
        "/api/channels",
        "/api/channel-events",
        "/api/settings/shared",
        "/api/settings/conversation-naming",
        "/api/settings/prompt-optimization",
      ].includes(pathname) ||
        /^\/api\/receipts\/[a-zA-Z0-9-]{1,100}$/.test(pathname))) ||
    (options.method === "POST" &&
      (/^\/api\/read\/[a-zA-Z]+$/.test(pathname) || WORKSPACE_READ_ENDPOINT_BY_PATH.has(pathname) || pathname === "/api/settings/environments"));
  // 保留调用方显式标脏（如次通道 WS 断连/401/503）的故障源，避免 remainingRoutes 或冷却回退复活已标脏次通道并误挂 8s 强杀。
  const excludedByCaller = new Set(
    (Array.isArray(measurements) ? measurements : [])
      .filter(item => item?.status === "unavailable" && typeof item.origin === "string")
      .map(item => item.origin),
  );
  const eligible = routes().filter(route => supportsRequest(route, path, options.method));
  let candidates = orderedRoutes(eligible, measurements);
  if (!candidates.length && read) {
    // 按 6072e9be6 恢复（LP-0671 / LP-0674）：旧位置 assets/harness/features/session/login.js:583-642,695-713；
    // 首屏 GET /api/session 503 或断网失败将主路由置为 failures>0 后，显式恢复探测（recoveryProbe）或冷却期满的只读请求
    // 须允许重新探测同源线路，避免永久死锁于“当前没有可用的请求线路”；
    // 若 GET /api/session recoveryProbe 使用默认模块 channelMeasurements（非调用方显式排除次通道），不得被陈旧 unavailable 阻断同源主路由；
    // 仍严格遵守 429/Retry-After 限流窗与调用方显式排除集合。
    const now = Date.now();
    const isExplicitSessionRecoveryProbe = pathname === "/api/session" && options.method === "GET" && recoveryProbe === true;
    const bypassDefaultStaleExclusion = isExplicitSessionRecoveryProbe && measurements === channelMeasurements;
    const fallbackEligible = bypassDefaultStaleExclusion ? eligible : eligible.filter(route => !excludedByCaller.has(route.origin));
    candidates =
      isExplicitSessionRecoveryProbe || (pathname.startsWith("/api/receipts/") && options.method === "GET")
        ? fallbackEligible.filter(route => health(route).retryAfterUntil <= now)
        : orderedRoutes(fallbackEligible, measurements, { allowCooldownProbe: true });
  }
  // 单通道模式（仅唯一同源主线路、无可用次通道可故障切换）下，前一次单连接超时或切网闪断把主线路标为 failures>0 后，
  // 只要未处于服务端显式 429 / Retry-After 限流窗且未被调用方排除，允许新发起的读写请求直接尝试该同源主线路，
  // 避免手机网络恢复后的 15~60s 冷却期内将重发消息、队列操作及 abandonReceipt 直接拦在本地误报“当前没有可用的请求线路”。
  if (
    !candidates.length &&
    eligible.length === 1 &&
    !eligible[0].token &&
    !excludedByCaller.has(eligible[0].origin) &&
    health(eligible[0]).retryAfterUntil <= Date.now()
  ) {
    candidates = [eligible[0]];
  }
  if (!candidates.length) throw notSubmitted("当前没有可用的请求线路，请等待连接恢复后重试。");
  const observedGeneration = generation;
  const expectedServer = configuration?.serverId;
  headers.set("skip_zrok_interstitial", "1");
  headers.set("ngrok-skip-browser-warning", "1");
  let failure;
  const attempted = new Set();
  const remainingRoutes = () =>
    attempted.size >= 2
      ? []
      : orderedRoutes(
          routes().filter(route => supportsRequest(route, path, options.method) && !attempted.has(route.origin) && !excludedByCaller.has(route.origin)),
        );
  // 动作仍只提交一次；只有这些重复安全的读取允许顺序尝试另一条授权线路。
  while (candidates.length && attempted.size < (read ? 2 : 1)) {
    const route = candidates[0];
    if (attempted.size && (observedGeneration !== generation || options.signal?.aborted)) break;
    attempted.add(route.origin);
    const requestSequence = ++routeRequestSequence;
    const controller = read ? new AbortController() : null;
    const abort = () => controller?.abort(options.signal?.reason);
    const startedAt = performance.now();
    let timer = null;
    const routeChanged = () => {
      if (observedGeneration !== generation) controller?.abort(new DOMException("授权已更新", "AbortError"));
      else if (remainingRoutes().length) {
        if (
          !routes().some(current => current.origin === route.origin) ||
          health(route).retryAt > Date.now() ||
          channelMeasurements.some(value => value.origin === route.origin && value.status === "unavailable")
        )
          controller?.abort(new DOMException("读取线路已失效", "TimeoutError"));
        else if (timer === null)
          timer = setTimeout(
            () => controller?.abort(new DOMException("读取线路响应超时", "TimeoutError")),
            Math.max(0, readRouteTimeout - (performance.now() - startedAt)),
          );
      } else {
        clearTimeout(timer);
        timer = null;
      }
    };
    if (options.signal?.aborted) abort();
    else if (controller) options.signal?.addEventListener("abort", abort, { once: true });
    if (controller) {
      listeners.add(routeChanged);
      routeChanged();
    }
    const attemptOptions = { ...fetchOptions, signal: controller?.signal || fetchOptions.signal };
    const attemptHeaders = new Headers(headers);
    if (route.token) attemptHeaders.set("Authorization", `Bearer ${route.token}`);
    let receivedResponse = false;
    let response;
    const trace = traceDiagnosticRequest(path, attemptOptions, route.origin);
    try {
      response = await fetch(new URL(trace.path || path, route.origin), {
        ...attemptOptions,
        headers: attemptHeaders,
        credentials: route.token ? "omit" : options.credentials,
        redirect: "error",
      });
      receivedResponse = true;
      trace.response(response);
      if (route.token && response.headers.get("x-codex-channel-server") !== expectedServer)
        throw Object.assign(new Error("发送线路服务身份不匹配，请核对原请求回执，勿重复发送。"), {
          responseReadFailed: true,
          outcomeUnknown: true,
        });
      const value = await consume(response);
      if (read && (observedGeneration !== generation || attemptOptions.signal?.aborted))
        throw attemptOptions.signal?.reason || new DOMException("读取已取消", "AbortError");
      const result = action ? validateRemoteReceipt(value, headers.get("Idempotency-Key")) : value;
      if (observedGeneration === generation) healthyRoute(route, requestSequence);
      trace.finish();
      return result;
    } catch (error) {
      trace.finish(error);
      if (route.token) error.secondaryChannel = true;
      failure = error;
      const cancelled = attemptOptions.signal?.aborted && attemptOptions.signal.reason?.name !== "TimeoutError";
      const attemptTimedOut = controller?.signal.aborted && controller.signal.reason?.name === "TimeoutError";
      const transportFailure = !receivedResponse || error.responseReadFailed || attemptTimedOut;
      // 某项原生能力不可用，不代表接入服务或其它功能的线路故障。
      // 仍保留网络/网关错误、服务级测速失败与 Retry-After 的退避。
      const featureReadFailure =
        read &&
        (pathname.startsWith("/api/read/") || pathname.startsWith("/api/workspace/")) &&
        !transportFailure &&
        error.code === 503 &&
        error.remoteApplicationError === true &&
        !response?.headers.get("Retry-After")?.trim();
      let currentFailure = true;
      // 功能错误对线路健康保持中性，不能清除并发测速/网关失败建立的退避。
      if (!featureReadFailure && !cancelled && observedGeneration === generation && (transportFailure || [429, 502, 503, 504].includes(error.code)))
        currentFailure = failedRoute(route, response, requestSequence);
      if (!cancelled && currentFailure && (transportFailure || (route.token && error.code === 401 && !error.backendAuthRequired)))
        onUnavailable?.(route.origin);
      if (
        !read ||
        featureReadFailure ||
        cancelled ||
        options.signal?.aborted ||
        observedGeneration !== generation ||
        error.outcomeUnknown ||
        (receivedResponse && !attemptTimedOut && !error.responseReadFailed && ![429, 502, 503, 504].includes(error.code))
      )
        throw error;
    } finally {
      clearTimeout(timer);
      if (controller) {
        options.signal?.removeEventListener("abort", abort);
        listeners.delete(routeChanged);
      }
    }
    candidates = remainingRoutes();
  }
  throw failure || notSubmitted("当前没有可用的请求线路，请等待连接恢复后重试。");
}

export const sendRemoteMessage = requestRemote;

function connectionProbe(route, options) {
  const observedGeneration = generation;
  const key = routeKey(route);
  const pending = connectionProbes.get(key);
  if (pending && !pending.controller.signal.aborted) {
    return pending;
  }
  const controller = new AbortController();
  const abort = () => controller.abort(new DOMException("连接测速已取消", "AbortError"));
  const timer = setTimeout(() => controller.abort(new DOMException("连接测速超时", "TimeoutError")), 15000);
  const expectedServer = configuration?.serverId;
  const headers = new Headers(options.headers);
  headers.set("skip_zrok_interstitial", "1");
  headers.set("ngrok-skip-browser-warning", "1");
  if (route.token) headers.set("Authorization", `Bearer ${route.token}`);
  const startedAt = performance.now();
  const checkTakeover = () => {
    if (observedGeneration !== generation || performance.now() - startedAt < readRouteTimeout) return;
    if (orderedRoutes().some(other => other.origin !== route.origin && (other.measurement?.status === "ready" || health(other).version > 0)))
      controller.abort(new DOMException("已有健康备用线路，停止等待慢速测速", "TimeoutError"));
  };
  const takeoverTimer = setTimeout(checkTakeover, readRouteTimeout);
  listeners.add(checkTakeover);
  health(route).probeAt = Date.now();
  const entry = { controller, users: new Set(), promise: null, sequence: ++routeRequestSequence };
  const trace = traceDiagnosticRequest("/api/session", { ...options, signal: controller.signal }, route.origin);
  latencyObservations.add(abort);
  connectionProbes.set(key, entry);
  entry.promise = (async () => {
    try {
      const response = await fetch(new URL(trace.path || "/api/session", route.origin), {
        ...options,
        headers,
        credentials: route.token ? "omit" : options.credentials,
        redirect: "error",
        signal: controller.signal,
      });
      trace.response(response);
      if (route.token && response.headers.get("x-codex-channel-server") !== expectedServer) throw new Error("第二通道服务身份不匹配");
      // 只缓存这个小型测速响应，使并发调用仍各自执行原有响应校验。
      const body = await response.arrayBuffer();
      const result = {
        body,
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        milliseconds: performance.now() - startedAt,
      };
      if (observedGeneration === generation) {
        const state = health(route);
        if (response.ok) {
          if (healthyRoute(route, entry.sequence)) {
            state.measurement = state.retryAt > Date.now() ? { status: "unavailable" } : { status: "ready", milliseconds: result.milliseconds };
            changed();
          }
        } else if (route.token || response.status !== 401) failedRoute(route, response, entry.sequence);
      }
      trace.finish(response.ok ? null : Object.assign(new Error("连接测速失败"), { code: response.status }));
      return result;
    } catch (error) {
      if (observedGeneration === generation && (!controller.signal.aborted || controller.signal.reason?.name === "TimeoutError")) {
        failedRoute(route, null, entry.sequence);
      }
      trace.finish(error);
      throw error;
    } finally {
      clearTimeout(timer);
      clearTimeout(takeoverTimer);
      listeners.delete(checkTakeover);
      latencyObservations.delete(abort);
      if (connectionProbes.get(key) === entry) connectionProbes.delete(key);
    }
  })();
  return entry;
}

export async function raceRemoteRead(path, options, consume, onLatency = null, { recoveryProbe = false } = {}) {
  prepareRemoteTunnelAccess();
  const forwardOptions = recoveryProbe ? { ...options, recoveryProbe: true } : options;
  if (path !== "/api/session" || options.method !== "GET" || typeof onLatency !== "function") return requestRemote(path, forwardOptions, consume);
  if (options.signal?.aborted) throw options.signal.reason || new DOMException("连接已取消", "AbortError");
  // 显式点击仍发起只读探测，不把可能滞后的浏览器 online 标记当成服务不可达的结论。
  if (globalThis.document?.hidden || (!browserNetworkAvailable() && !recoveryProbe)) return requestRemote(path, forwardOptions, consume);
  const available = routes();
  const active = orderedRoutes(available)[0];
  const now = Date.now();
  const candidates = available.filter(route => {
    const state = health(route);
    const pending = connectionProbes.get(routeKey(route));
    if (pending && !pending.controller.signal.aborted) return true;
    const due = state.retryAt <= now && (!state.measurement || now - state.probeAt >= probeInterval);
    // 用户要求网络恢复和手动点击立即探测：仅 GET /api/session 可越过网络故障退避，
    // 不提前把线路标为健康，也不越过 429/Retry-After；成功后沿用 healthyRoute 恢复线路。
    if (recoveryProbe && state.retryAfterUntil <= now) return true;
    // 活动线路读取当前会话状态；备用线路只在到期时补测，不复用旧业务响应。
    if (due || active?.origin === route.origin) return true;
    if (state.measurement)
      onLatency({
        origin: route.origin,
        name: remoteChannelRoutes().find(value => value.origin === route.origin)?.name,
        ...state.measurement,
      });
    return false;
  });
  if (!candidates.length) {
    const retryAfterMs = recoveryProbe ? Math.max(0, Math.min(...available.map(route => health(route).retryAfterUntil)) - now) : 0;
    throw Object.assign(
      new Error(retryAfterMs > 0 ? `服务暂时限制请求，请在 ${Math.ceil(retryAfterMs / 1000)} 秒后重试。` : "线路正在等待重试，请稍后再试。"),
      { notSubmitted: true },
    );
  }
  const observedGeneration = generation;
  const names = remoteChannelRoutes();
  const attemptRoute = async route => {
    const entry = connectionProbe(route, options);
    const user = {};
    entry.users.add(user);
    let abort;
    try {
      const result = await new Promise((resolve, reject) => {
        abort = () => {
          entry.users.delete(user);
          if (!entry.users.size) entry.controller.abort(options.signal?.reason);
          reject(options.signal.reason || new DOMException("连接已取消", "AbortError"));
        };
        options.signal?.addEventListener("abort", abort, { once: true });
        if (options.signal?.aborted) abort();
        entry.promise.then(resolve, reject);
      });
      if (observedGeneration !== generation || options.signal?.aborted) throw options.signal?.reason || new DOMException("授权已更新", "AbortError");
      const value = await consume(
        new Response(result.body, {
          status: result.status,
          statusText: result.statusText,
          headers: result.headers,
        }),
      );
      if (observedGeneration !== generation || options.signal?.aborted) throw options.signal?.reason || new DOMException("授权已更新", "AbortError");
      if (entry.sequence >= health(route).version)
        onLatency({
          origin: route.origin,
          name: names.find(value => value.origin === route.origin)?.name,
          ...(health(route).retryAt > Date.now() ? { status: "unavailable" } : { status: "ready", milliseconds: result.milliseconds }),
        });
      return value;
    } catch (error) {
      if (route.token) error.secondaryChannel = true;
      const cancelled =
        (options.signal?.aborted && options.signal.reason?.name !== "TimeoutError") ||
        (entry.controller.signal.aborted && entry.controller.signal.reason?.name !== "TimeoutError");
      // 主同源 401 属于本机/设备鉴权失效而非网络线路故障，绝不可把同源主路由标脏为 unavailable 阻断紧随其后的本机 401 恢复探测。（LP-0671）
      const isPrimaryAuthFailure = !route.token && error?.code === 401 && !error?.backendAuthRequired;
      if (!cancelled && !isPrimaryAuthFailure && observedGeneration === generation && entry.sequence >= health(route).version)
        onLatency({ origin: route.origin, name: names.find(value => value.origin === route.origin)?.name, status: "unavailable" });
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", abort);
      entry.users.delete(user);
    }
  };
  const attempts = candidates.map(attemptRoute);
  const standby = available.filter(route => !candidates.some(candidate => candidate.origin === route.origin));
  let finished = false,
    recovering = false,
    timer = null;
  const recovery = standby.length
    ? new Promise((resolve, reject) => {
        const recover = () => {
          if (finished || recovering) return;
          recovering = true;
          if (observedGeneration !== generation || options.signal?.aborted) {
            reject(options.signal?.reason || new DOMException("授权已更新", "AbortError"));
            return;
          }
          const route = orderedRoutes(standby)[0];
          if (!route) {
            reject(new Error("备用线路暂不可用"));
            return;
          }
          // 这是活动线路阻塞后的真实状态读取，不使用备用线路的旧业务响应。
          void attemptRoute(route).then(resolve, reject);
        };
        timer = setTimeout(recover, readRouteTimeout);
        void Promise.allSettled(attempts).then(results => {
          if (results.every(result => result.status === "rejected")) recover();
        });
      })
    : null;
  try {
    return await Promise.any(recovery ? [...attempts, recovery] : attempts);
  } catch (error) {
    throw error.errors?.[0] || error;
  } finally {
    finished = true;
    clearTimeout(timer);
  }
}

const configurationRevision = value => value?.revision ?? 0;
function staleConfiguration(value) {
  const latest = configuration || latestConfigurationVersion;
  return value && latest && value.serverId === latest.serverId && configurationRevision(value) < configurationRevision(latest);
}
function rememberConfigurationVersion(value) {
  if (value) latestConfigurationVersion = { serverId: value.serverId, revision: configurationRevision(value) };
}

async function discover() {
  if (!deviceId || discoveryPending) return discoveryPending;
  const observed = generation,
    expectedDevice = deviceId;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new DOMException("线路发现超时", "TimeoutError")), 12000);
  const pending = (async () => {
    const value = await requestRemote("/api/channels", { method: "GET", credentials: "same-origin", signal: controller.signal }, async response => {
      if (!response.ok) throw new Error("第二通道发现暂不可用");
      const value = await response.json();
      if (
        value.ok !== true ||
        value.schemaVersion !== 1 ||
        value.deviceId !== expectedDevice ||
        !/^[a-f0-9-]{36}$/.test(value.serverId) ||
        !/^[a-f0-9]{64}$/.test(value.token) ||
        !Number.isSafeInteger(value.expiresAtMs) ||
        value.expiresAtMs <= Date.now() ||
        (value.requestRoutingVersion !== undefined && value.requestRoutingVersion !== 2) ||
        (value.requestRoutingVersion === 2 && !/^[a-f0-9]{64}$/.test(value.mediaToken || "")) ||
        (value.revision !== undefined && (!Number.isSafeInteger(value.revision) || value.revision < 0)) ||
        (value.secondaryEnabled !== undefined && typeof value.secondaryEnabled !== "boolean") ||
        (value.sendActions !== undefined &&
          (!Array.isArray(value.sendActions) ||
            value.sendActions.length > messageActions.size ||
            value.sendActions.some(action => !messageActions.has(action)))) ||
        !Array.isArray(value.origins) ||
        value.origins.length > 2 ||
        value.origins.some(origin => !validOrigin(origin))
      )
        throw new Error("第二通道发现数据无效");
      return value;
    });
    if (generation !== observed || deviceId !== expectedDevice || staleConfiguration(value)) return;
    configuration = value;
    lastDiscoveryAt = Date.now();
    rememberConfigurationVersion(value);
    changed();
  })()
    .catch(() => {
      /* The primary connection remains usable while discovery retries. */
    })
    .finally(() => {
      clearTimeout(timeout);
      if (discoveryPending !== pending) return;
      discoveryPending = null;
      if (discoveryAgain && generation === observed && deviceId === expectedDevice) {
        discoveryAgain = false;
        void discover();
      }
    });
  discoveryPending = pending;
  return pending;
}

export function activateRemoteChannels(id) {
  // Elves 桌面始终使用本机 Harness，不能因公网链路设置切走请求或影响启动。
  if (globalThis.__ELVES_CLIENT__) return;
  if (id !== deviceId) {
    clearRemoteChannels();
    deviceId = id;
  }
  if (!discoveryTimer) {
    discoveryTimer = setInterval(() => {
      if (globalThis.document?.hidden || !browserNetworkAvailable()) return;
      const now = Date.now();
      // 未启用次通道且凭证未临期时，将后台 /api/channels 探测从 60s 放宽至 5 分钟，减少单通道公网冗余请求。
      const singleChannelStable =
        configuration &&
        configuration.secondaryEnabled === false &&
        (!Array.isArray(configuration.origins) || configuration.origins.length <= 1) &&
        Number.isFinite(configuration.expiresAtMs) &&
        configuration.expiresAtMs - now > CHANNEL_EXPIRY_REFRESH_MARGIN_MS &&
        lastDiscoveryAt > 0 &&
        now - lastDiscoveryAt < SINGLE_CHANNEL_DISCOVERY_INTERVAL_MS;
      if (singleChannelStable) return;
      void discover();
    }, 60000);
    void discover();
  }
}

// One ordered sequence for both sockets. The bounded journal repairs missing frames.
export function observeChannelConfiguration(listener) {
  let lastGeneration = generation;
  const update = () => {
    const explicitClear = !configuration && generation !== lastGeneration;
    lastGeneration = generation;
    listener(
      configuration
        ? {
            ...configuration,
            measurements: channelMeasurements,
            channelRequestVersion: fullRequestRouting ? 2 : 1,
          }
        : null,
      { explicitClear },
    );
  };
  listeners.add(update);
  update();
  return () => listeners.delete(update);
}

// Called only by the same-origin SharedWorker's trusted MessagePorts.
export function applyChannelConfiguration(value, { preserveReadyMeasurements = false } = {}) {
  if (
    value &&
    (!Array.isArray(value.origins) ||
      value.origins.some(origin => !validOrigin(origin)) ||
      !/^[a-f0-9]{64}$/.test(value.token) ||
      (value.revision !== undefined && (!Number.isSafeInteger(value.revision) || value.revision < 0)) ||
      (value.secondaryEnabled !== undefined && typeof value.secondaryEnabled !== "boolean"))
  )
    return;
  if (staleConfiguration(value)) return;
  const previousConfiguration = configuration;
  configuration = value;
  rememberConfigurationVersion(value);
  if (value?.channelRequestVersion === 1) fullRequestRouting = false;
  else if (value?.channelRequestVersion === 2 && !isAndroidContainer()) fullRequestRouting = true;
  const nextMeasurements = Array.isArray(value?.measurements) ? value.measurements : [];
  const sameVersion = Boolean(
    value &&
      previousConfiguration &&
      value.serverId === previousConfiguration.serverId &&
      configurationRevision(value) === configurationRevision(previousConfiguration),
  );
  const nextHasKnown = nextMeasurements.some(item => item?.status === "ready" || item?.status === "unavailable");
  const currentHasReady = channelMeasurements.some(item => item?.status === "ready");
  // 仅保护冷启动未测速新端口推送的占位 unknown 不覆盖 Worker 内已有 ready 测速；
  // 已测速端口在断线或手动恢复时主动重置为 unknown（清除过期 unavailable）必须立即生效。
  if (!(preserveReadyMeasurements && sameVersion && !nextHasKnown && currentHasReady)) {
    setRemoteChannelMeasurements(nextMeasurements);
  }
  changed();
}

export function handleRemoteChannelEvent(event) {
  if (event?.method !== "remote/channelsChanged") return false;
  const params = event.params;
  const latest = configuration || latestConfigurationVersion;
  if (
    !/^[a-f0-9-]{36}$/.test(event.channelEpoch || "") ||
    (latest && event.channelEpoch !== latest.serverId) ||
    !Number.isSafeInteger(params?.revision) ||
    params.revision < 0 ||
    typeof params.secondaryEnabled !== "boolean" ||
    params.revision <= configurationRevision(latest)
  )
    return true;
  latestConfigurationVersion = { serverId: event.channelEpoch, revision: params.revision };
  if (configuration)
    configuration = {
      ...configuration,
      revision: params.revision,
      secondaryEnabled: false,
      origins: configuration.origins.filter(origin => origin === primaryOrigin()),
    };
  // 事件只撤下旧线路；开启后的地址和凭证仍须通过授权发现重新确认。
  channelMeasurements = channelMeasurements.filter(value => value.origin === primaryOrigin());
  measurementSignature = JSON.stringify(channelMeasurements);
  changed();
  if (deviceId) {
    if (discoveryPending) discoveryAgain = true;
    else void discover();
  }
  return true;
}

// WS 握手和 HTTP 日志共用同一信封，回放条目必须属于这次握手，不能再嵌套握手来改变服务身份。
function validStreamReady(value) {
  if (value?.method !== "remote/streamReady" || typeof value.channelEpoch !== "string" || !value.channelEpoch.trim()) return false;
  if (!Number.isSafeInteger(value.cursor) || value.cursor < 0) return false;
  if (value.events === undefined) return true;
  return (
    Array.isArray(value.events) &&
    value.events.every(
      event =>
        typeof event?.method === "string" &&
        event.method &&
        event.method !== "remote/streamReady" &&
        event.channelEpoch === value.channelEpoch &&
        Number.isSafeInteger(event.channelSequence) &&
        event.channelSequence > value.cursor,
    )
  );
}

export class ChannelEventMerger {
  constructor(deliver, gap) {
    this.deliver = deliver;
    this.gap = gap;
    this.epoch = null;
    this.cursor = 0;
    this.continuous = false;
    this.pending = new Map();
    this.retired = new Set();
  }
  accept(event) {
    if (!event || typeof event.method !== "string") {
      this.continuous = false;
      this.gap();
      return;
    }
    if (event.method === "remote/streamReady") {
      if (!validStreamReady(event) || this.retired.has(event.channelEpoch)) return false;
      if (event.channelEpoch !== this.epoch) {
        const hadPreviousEpoch = this.epoch !== null;
        if (this.epoch) this.retired.add(this.epoch);
        this.epoch = event.channelEpoch;
        this.cursor = event.cursor;
        // 首次建连建立基线后（hadPreviousEpoch === false），若后续持续存活不断连，游标即为连续有效；
        // 仅当 epoch 切换（服务端重启）或 reset:true 时标记不连续触发重同步。
        this.continuous = !hadPreviousEpoch && !event.reset;
        this.pending.clear();
        this.deliver({ method: "remote/resync", channelEpoch: this.epoch });
      } else if (event.reset) {
        if (event.cursor > this.cursor) this.cursor = event.cursor;
        this.continuous = false;
        this.pending.clear();
        this.deliver({ method: "remote/resync", channelEpoch: this.epoch });
      } else {
        this.continuous = true;
      }
      for (const entry of event.events || []) this.accept(entry);
      this.continuous = this.continuous && this.pending.size === 0;
      return true;
    }
    if (!Number.isSafeInteger(event.channelSequence)) {
      if (event.method === "remote/resync") {
        this.continuous = false;
        if (event.params?.threadId) this.deliver(event);
        else this.gap();
      } else this.deliver(event);
      return;
    }
    if (event.channelEpoch !== this.epoch || event.channelSequence <= this.cursor) return;
    this.pending.set(event.channelSequence, event);
    while (this.pending.has(this.cursor + 1)) {
      const next = this.pending.get(++this.cursor);
      this.pending.delete(this.cursor);
      this.deliver(next);
    }
    if (this.pending.size > 256) {
      this.requireSnapshot();
    } else if (this.pending.size) {
      this.continuous = false;
      this.gap();
    } else if (this.epoch) {
      // gap 补齐清空 pending 后恢复游标连续态。
      this.continuous = true;
    }
  }
  requireSnapshot() {
    // 传输层放弃无法补齐的缺口，由各窗口以完整快照核对；不把丢失区间算作已应用。
    if (this.pending.size) this.cursor = Math.max(...this.pending.keys());
    this.continuous = false;
    this.pending.clear();
    this.deliver({ method: "remote/resync" });
  }
  query() {
    return this.epoch ? `?epoch=${encodeURIComponent(this.epoch)}&after=${this.cursor}` : "";
  }
}

// 只读查询 WS 复用通道（Read-Over-WS）：复用当前唯一活跃且完成握手的 /api/events/ws 连接
// （或由 events-client.js 注册的 SharedWorker MessagePort 桥接），
// 突破 HTTP/1.1 同源 6 连接池限制并支持 rpcCancel 穿透取消；断连、半开静默或未就绪时自动回落 HTTP。
let activeRpcChannel = null;
let readOverWsBridge = null;
let wsRpcSequence = 0;
// 与后端 crates/elves-harness/src/lib.rs 对齐的 6 字节二进制 gzip 帧协议头：[0x7A][0x01][inflatedLen u32 LE] + gzip 流。
// 前端按 inflatedLen 做 8 MiB Zip Bomb 硬拦截，并在流式解压时逐块累加校验，超长立刻取消流不落内存。
const WS_BINARY_GZIP_MAGIC = 0x7a;
const WS_BINARY_GZIP_KIND_JSON = 0x01;
const WS_BINARY_GZIP_HEADER_LEN = 6;
const MAX_WS_BINARY_INFLATED_BYTES = 8 * 1024 * 1024;
// 与后端 crates/elves-harness/src/channels.rs::request_path 对齐的次通道允许动作集合：
// 不支持的设置只读接口在次通道 WS 上直接返回 null 回落主通道 HTTP，避免浪费一次 403 往返。
const WS_SECONDARY_ALLOWED_PREFIX_ACTIONS = new Set([
  ...WORKSPACE_READ_ENDPOINTS.filter(entry => entry.secondaryAllowed).map(entry => entry.wsAction),
  "settings/shared",
  "settings/conversation-naming",
  "settings/prompt-optimization",
  "settings/environments",
  "settings/instructions",
  "settings/instance",
]);

function wsActionAllowedOnSecondary(action) {
  if (typeof action !== "string" || !action) return false;
  if (!action.includes("/")) return true;
  if (!fullRequestRouting || configuration?.requestRoutingVersion !== 2) return false;
  return WS_SECONDARY_ALLOWED_PREFIX_ACTIONS.has(action);
}

export async function decodeWsBinaryJsonFrame(raw) {
  let bytes;
  if (raw instanceof Uint8Array) bytes = raw;
  else if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);
  else if (ArrayBuffer.isView(raw)) bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  else if (raw && typeof raw.arrayBuffer === "function") bytes = new Uint8Array(await raw.arrayBuffer());
  else throw new Error("ws-binary-frame-unsupported-type");
  if (bytes.byteLength < WS_BINARY_GZIP_HEADER_LEN || bytes[0] !== WS_BINARY_GZIP_MAGIC || bytes[1] !== WS_BINARY_GZIP_KIND_JSON) {
    throw new Error("ws-binary-frame-invalid-header");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const expectedLen = view.getUint32(2, true);
  if (!expectedLen || expectedLen > MAX_WS_BINARY_INFLATED_BYTES) {
    throw new Error("ws-binary-frame-invalid-length");
  }
  if (typeof DecompressionStream !== "function") {
    throw new Error("ws-binary-frame-no-decompression-stream");
  }
  const gzipPayload = bytes.subarray(WS_BINARY_GZIP_HEADER_LEN);
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const writePromise = writer
    .write(gzipPayload)
    .then(() => writer.close())
    .catch(() => {});
  const reader = ds.readable.getReader();
  const out = new Uint8Array(expectedLen);
  let offset = 0;
  let failed = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      if (offset + value.byteLength > expectedLen) {
        throw new Error("ws-binary-frame-overflow");
      }
      out.set(value, offset);
      offset += value.byteLength;
    }
  } catch (error) {
    failed = true;
    try {
      await reader.cancel(error);
    } catch {}
    try {
      await writer.abort(error);
    } catch {}
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {}
    if (!failed) await writePromise;
    else void writePromise;
  }
  if (offset !== expectedLen) {
    throw new Error("ws-binary-frame-length-mismatch");
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(out);
  return JSON.parse(text);
}

export function measurementsExcludingOrigin(origin, base = channelMeasurements) {
  const list = Array.isArray(base) ? base : [];
  if (!origin) return list;
  let found = false;
  const next = list.map(item => {
    if (item?.origin !== origin) return item;
    found = true;
    return { ...item, status: "unavailable" };
  });
  if (!found) next.push({ origin, status: "unavailable" });
  // 用不可枚举元数据精确记录本次显式排除的故障源，避免 shell.js 回落时把 base 中旧的 unavailable 项误当作新故障重标脏并冲掉在途恢复探测。
  const excludedOrigins = [...new Set([...(Array.isArray(base?.excludedOrigins) ? base.excludedOrigins : []), origin])];
  Object.defineProperty(next, "excludedOrigins", {
    value: excludedOrigins,
    enumerable: false,
    configurable: true,
  });
  return next;
}
// 后端 /api/events/ws 每 15s 下发一次 remote/heartbeat JSON 帧，新版并支持客户端主动 ping/pong 探活：
// 1) 若支持 ping，RPC 发出后 5s 零下行帧即主动发 ping（3s 超时），8s 内识别半开死链并平滑回落 HTTP，健康慢查询收到 pong 后继续等待；
// 2) 旧版服务端兜底沿用可见态 35s 空闲判死与单次 RPC 22s 静默检测，避免读请求死等到 60s 超时。
const WS_RPC_IDLE_STALE_MS = 35000;
const WS_RPC_SILENCE_CHECK_MS = 22000;
const WS_RPC_PING_TRIGGER_MS = 5000;
const WS_PING_IDLE_TRIGGER_MS = 20000;
const WS_PING_TIMEOUT_MS = 3000;
const WS_PING_MIN_INTERVAL_MS = 1000;
const WS_NETWORK_CHANGE_PING_TIMEOUT_MS = 2500;
const WS_PING_MAX_TIMEOUT_MS = 12000;
const WS_OPEN_TIMEOUT_MS = 15000;
const WS_IDLE_FALLBACK_TIMEOUT_MS = 45000;
const WS_OFFLINE_DEBOUNCE_MS = 1200;
// 在静态导入期抢先记录最近一次切回可见的时间戳（早于 page-lifecycle / side-panel 等业务监听），
// 防止后台切回前台瞬间首个同步读请求抢跑 stream.resume() 触发 35s 半开静默误杀。
let lastVisibleResumeAt = 0;
if (typeof globalThis.document?.addEventListener === "function") {
  globalThis.document.addEventListener("visibilitychange", () => {
    if (!globalThis.document?.hidden) lastVisibleResumeAt = Date.now();
  });
}

function visibleResumeGraceUntil(now) {
  if (!lastVisibleResumeAt) return 0;
  if (now >= lastVisibleResumeAt + 20000) {
    // 正常到期后立即清零，防止后续 NTP 大幅回拨复活历史已过期的宽限期。
    lastVisibleResumeAt = 0;
    return 0;
  }
  if (lastVisibleResumeAt > now) {
    // 唤醒宽限期内遭遇 NTP 回拨：钳位为 now 保留 20s 宽限等首帧心跳，同时封顶杜绝 Δ+20s 死链失明。
    lastVisibleResumeAt = now;
  }
  return lastVisibleResumeAt + 20000;
}

export function setReadOverWsBridge(bridge) {
  readOverWsBridge = typeof bridge === "function" ? bridge : null;
  return () => {
    if (readOverWsBridge === bridge) readOverWsBridge = null;
  };
}

function rejectRpcPending(channel, reason, { markChannelFault = false } = {}) {
  if (!channel || !channel.pending.size) return;
  const error = Object.assign(new Error(reason || "WS 读通道已断开"), {
    wsTransportUnavailable: true,
    origin: markChannelFault ? channel.origin || null : null,
    secondaryChannel: markChannelFault ? Boolean(channel.secondary) : false,
  });
  const entries = [...channel.pending.values()];
  channel.pending.clear();
  for (const item of entries) {
    item.clearTimer?.();
    if (item.signal && item.onAbort) item.signal.removeEventListener("abort", item.onAbort);
    item.reject(error);
  }
}

export function requestReadOverWs(action, payload, signal = null) {
  const channel = activeRpcChannel;
  if (!channel || !channel.socket || channel.socket.readyState !== 1 || typeof channel.socket.send !== "function") {
    if (typeof readOverWsBridge === "function") {
      return readOverWsBridge(action, payload, signal);
    }
    return Promise.resolve(null);
  }
  if (channel.secondary && !wsActionAllowedOnSecondary(action)) {
    return Promise.resolve(null);
  }
  if (signal?.aborted) {
    const err =
      signal.reason instanceof Error
        ? signal.reason
        : typeof DOMException === "function"
          ? new DOMException(String(signal.reason || "请求已取消"), "AbortError")
          : Object.assign(new Error("请求已取消"), { name: "AbortError" });
    return Promise.reject(err);
  }
  const now = Date.now();
  const visible = !globalThis.document?.hidden;
  const graceUntil = Math.max(typeof channel.getGraceUntil === "function" ? channel.getGraceUntil(now) : 0, visibleResumeGraceUntil(now));
  if (visible && now >= graceUntil && channel.lastActivityAt && now - channel.lastActivityAt > WS_RPC_IDLE_STALE_MS) {
    const { origin, secondary } = channel;
    channel.onStall?.("socket-idle-timeout");
    if (secondary && origin) {
      return Promise.reject(
        Object.assign(new Error("WS 读通道半开静默超时"), {
          wsTransportUnavailable: true,
          origin,
          secondaryChannel: true,
        }),
      );
    }
    return Promise.resolve(null);
  }
  const id = `r${++wsRpcSequence}-${now.toString(36)}`;
  return new Promise((resolve, reject) => {
    let silenceTimer = null;
    let pingProbeTimer = null;
    // 用单调递增下行帧计数（而非墙上时钟 Date.now）判定 RPC 期间通道是否活跃，彻底免疫 NTP 时钟回拨误杀健康慢读。
    let silenceBaselineSeq = channel.activitySeq || 0;
    let pingBaselineSeq = channel.activitySeq || 0;
    const clearTimer = () => {
      if (silenceTimer != null) {
        clearTimeout(silenceTimer);
        silenceTimer = null;
      }
      if (pingProbeTimer != null) {
        clearTimeout(pingProbeTimer);
        pingProbeTimer = null;
      }
    };
    // 自重挂 5s 轻量 ping 巡检：无论切网发生在慢读前 5s 内还是收到无关帧之后，以及首帧 streamReady 前发出的首批 RPC，
    // 只要连续 5s 零下行帧即主动发 3s 超时 ping，8s 内切出半开死链回落 HTTP，健康慢查询收 pong 续期零误杀。
    const armPingProbe = () => {
      if (pingProbeTimer != null) {
        clearTimeout(pingProbeTimer);
        pingProbeTimer = null;
      }
      pingBaselineSeq = channel.activitySeq || 0;
      pingProbeTimer = setTimeout(() => {
        pingProbeTimer = null;
        if (!channel.pending.has(id)) return;
        if (globalThis.document?.hidden) {
          armPingProbe();
          return;
        }
        const probeNow = Date.now();
        const probeGrace = Math.max(typeof channel.getGraceUntil === "function" ? channel.getGraceUntil(probeNow) : 0, visibleResumeGraceUntil(probeNow));
        if (probeNow < probeGrace) {
          armPingProbe();
          return;
        }
        const currentSeq = channel.activitySeq || 0;
        if (currentSeq > pingBaselineSeq) {
          armPingProbe();
          return;
        }
        if (typeof channel.supportsPing === "function" && channel.supportsPing()) {
          channel.probeAlive?.("heartbeat", WS_PING_TIMEOUT_MS);
        }
        armPingProbe();
      }, WS_RPC_PING_TRIGGER_MS);
    };
    const armSilenceWatch = () => {
      clearTimer();
      // 每次开启或重挂完整 22s 观察窗口（含 hidden / 宽限期续期）均同步推进基线，
      // 避免休眠或切后台前的陈旧帧在恢复后被误当作新窗口活性证明而多续期 22s 撞穿 60s 超时。
      silenceBaselineSeq = channel.activitySeq || 0;
      armPingProbe();
      silenceTimer = setTimeout(() => {
        silenceTimer = null;
        if (!channel.pending.has(id)) return;
        if (globalThis.document?.hidden) {
          armSilenceWatch();
          return;
        }
        const checkNow = Date.now();
        const checkGrace = Math.max(typeof channel.getGraceUntil === "function" ? channel.getGraceUntil(checkNow) : 0, visibleResumeGraceUntil(checkNow));
        if (checkNow < checkGrace) {
          armSilenceWatch();
          return;
        }
        if ((channel.activitySeq || 0) > silenceBaselineSeq) {
          // 期间收到过服务端心跳或业务事件，证明通道仍活跃（仅该查询耗时较长），续期继续等待。
          armSilenceWatch();
          return;
        }
        channel.onStall?.("socket-idle-timeout");
      }, WS_RPC_SILENCE_CHECK_MS);
    };
    const record = { resolve, reject, signal, onAbort: null, clearTimer };
    const onAbort = () => {
      clearTimer();
      if (!channel.pending.delete(id)) return;
      if (channel.socket.readyState === 1) {
        try {
          channel.socket.send(JSON.stringify({ type: "rpcCancel", id }));
        } catch {}
      }
      const err =
        signal?.reason instanceof Error
          ? signal.reason
          : typeof DOMException === "function"
            ? new DOMException(String(signal?.reason || "请求已取消"), "AbortError")
            : Object.assign(new Error("请求已取消"), { name: "AbortError" });
      reject(err);
    };
    record.onAbort = onAbort;
    channel.pending.set(id, record);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      channel.socket.send(
        JSON.stringify({
          type: "rpc",
          id,
          action,
          payload: payload && typeof payload === "object" ? payload : {},
        }),
      );
      armSilenceWatch();
    } catch {
      clearTimer();
      channel.pending.delete(id);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(null);
    }
  });
}

// 经已连通的 /api/events/ws 读通道执行只读 JSON RPC，遇 WS 未就绪、断连、429 并发满、
// 413 超大载荷或第二通道非业务鉴权/网关故障时返回 `{ handled: false }` 交由调用方回落 HTTP。
export async function readJsonOverWsOrFallback({
  action,
  payload,
  signal = null,
  afterRpc = null,
  isOkBody = null,
  buildError = null,
  onChannelFailure = null,
  readOverWs = requestReadOverWs,
}) {
  const createRpcError = rpc => {
    const error = buildError
      ? buildError(rpc.status, rpc.body)
      : Object.assign(new Error(rpc.body?.message || rpc.body?.error || `HTTP ${rpc.status}`), { code: rpc.status });
    if (rpc.secondaryChannel) error.secondaryChannel = true;
    return error;
  };
  try {
    const rpc = await readOverWs(action, payload, signal);
    afterRpc?.();
    if (rpc) {
      if (rpc.status >= 200 && rpc.status < 300) {
        if (isOkBody && !isOkBody(rpc.body)) throw createRpcError(rpc);
        return { handled: true, value: rpc.body };
      }
      const wsLargePayload = rpc.status === 413 && rpc.body?.wsPayloadTooLarge === true;
      // 仅第二通道非后端业务鉴权失效（backendAuthRequired !== true）或非结构化网关 502/503/504 才判定通道故障；
      // 后端经已连通 WS 返回的应用层结构化 502/503/504（body.ok === false）或单主通道错误必须原样抛出，避免误标脏唯一主通道锁死全站 HTTP。
      const wsChannelFailure =
        (rpc.status === 401 && rpc.secondaryChannel && rpc.body?.backendAuthRequired !== true) ||
        ([502, 503, 504].includes(rpc.status) && rpc.secondaryChannel && rpc.body?.ok !== false);
      if (wsChannelFailure && rpc.origin) {
        onChannelFailure?.(rpc.origin);
      }
      if (rpc.status !== 429 && !wsLargePayload && !wsChannelFailure) {
        throw createRpcError(rpc);
      }
    }
  } catch (wsError) {
    if (!wsError?.wsTransportUnavailable || signal?.aborted) throw wsError;
    if (wsError.secondaryChannel && wsError.origin) {
      onChannelFailure?.(wsError.origin);
    }
  }
  return { handled: false, value: undefined };
}

export function abortError(reason) {
  if (reason instanceof Error) return reason;
  if (typeof DOMException === "function") return new DOMException(String(reason || "请求已取消"), "AbortError");
  return Object.assign(new Error(String(reason || "请求已取消")), { name: "AbortError" });
}

// 回环不经过外部网卡；只忽略系统断网提示，真实 HTTP、WS 失败和授权失效照常处理。
export function usesLoopbackTransport() {
  const { protocol, hostname } = globalThis.location ?? {};
  return (protocol === "http:" || protocol === "https:") && (hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname));
}

export function browserNetworkAvailable() {
  return usesLoopbackTransport() || globalThis.navigator?.onLine !== false;
}

// 直连和共享流各自保留原生/HTTP 联网证据。浏览器追平即释放，滞后的离线事件保护 1500ms。
export function createStreamNetworkGuard() {
  let overrideAt = null;
  return {
    reset() {
      overrideAt = null;
    },
    restore(reason, offline, pending) {
      const online = browserNetworkAvailable();
      if ((reason === "poll" || reason === "manual") && (offline || (pending && !online))) return false;
      if (online) overrideAt = null;
      else if (["online", "route-change", "resume-open"].includes(reason)) overrideAt = Date.now();
      return true;
    },
    protected() {
      const now = Date.now();
      return overrideAt !== null && now >= overrideAt && now - overrideAt < 1500;
    },
    available() {
      const online = browserNetworkAvailable();
      if (online) overrideAt = null;
      return online || overrideAt !== null;
    },
  };
}

export function notifyStreamOnlineIfNotGuarded({ inactive = false, explicitOffline = false, explicitOfflineAt = 0, now = Date.now(), stream } = {}) {
  if (inactive) return false;
  // Android 原生刚在 1500ms 保护窗内宣告断网时，忽略滞后的旧 WebView window.online，不提前撤销 1.2s 拆流防抖。
  if (explicitOffline && now >= explicitOfflineAt && now - explicitOfflineAt < 1500) return false;
  stream.noteNetworkChange({ reason: "online", online: true });
  return true;
}

// ARCH-R45：统一侧栏只读轮询视图（subagent-views.js / task-views.js）的暂停收口：
// 推进代次、中止在途请求、复位在途标记、关闭标题同步状态、清理轮询定时器，并按需执行收尾回调（如停止 1 秒计时器）。
export function pausePollingState(state, { setHeadingSync = null, onAfterPause = null } = {}) {
  ++state.epoch;
  state.controller?.abort();
  state.controller = null;
  state.inFlight = false;
  setHeadingSync?.(false);
  clearTimeout(state.timer);
  state.timer = null;
  onAfterPause?.();
}

// ARCH-R45：统一侧栏只读轮询视图（subagent-views.js / task-views.js）的会话上下文作用域键序列化。
// 区分“会话/授权身份”（includeConnectionVersion = false）与“连接代次”（includeConnectionVersion = true）：
// 断线/重连递增 connectionVersion 时仅中止在途请求并重新核对，不得误判为会话切换而清空已展示列表或闪现骨架。
export function serializeViewContextKey(context, { includeConnectionVersion = true } = {}) {
  const current = context || {};
  const fields = [current.deviceId || "", current.cacheScope || "", current.threadId || ""];
  if (includeConnectionVersion) fields.push(current.connectionVersion ?? 0);
  return JSON.stringify(fields);
}

// 每条物理流只在持有者（SharedWorker 或直连页）调度重连，窗口只负责报告网络变化。
// 失败预算随线路保留，不能放在会被 dispose 的 socket 上；稳定 30 秒（两次服务端心跳）后重置。
class ConnectionSupervisor {
  retries = new Map();
  timer = null;
  readyState = 0;
  interruptedAt = null;

  ready(entry, stream, diagnostic) {
    if (this.readyState !== 0) return;
    entry.readyAt = Date.now();
    this.readyState = 1;
    if (this.interruptedAt !== null) {
      diagnostic("socket.recovered", entry, { phase: "ready", durationMs: Math.max(0, entry.readyAt - this.interruptedAt) });
      this.interruptedAt = null;
    }
    stream.onopen?.();
  }

  interrupted(stream, reason = "all-channels-disconnected") {
    if (this.readyState === 2) return;
    this.interruptedAt ??= Date.now();
    this.readyState = 0;
    stream.onerror?.({ reason });
  }

  failed(entry, constructFailed) {
    const now = Date.now();
    this.interruptedAt ??= now;
    const prior = this.retries.get(entry.origin);
    const stable = entry.readyAt != null && now - entry.readyAt >= 30000;
    const failures = stable ? 1 : (prior?.failures ?? 0) + 1;
    const delayMs = Math.min(10000, 500 * 2 ** Math.min(failures - 1, 5));
    this.retries.set(entry.origin, { failures, at: now + delayMs, constructFailed, resetEpoch: prior?.resetEpoch });
    return { delayMs, attempt: Math.min(10000, failures) };
  }

  wake(epoch) {
    for (const retry of this.retries.values()) {
      // 真实切网允许每代提前探一次；周期 HTTP 200、同代多个窗口唤醒都不能反复绕过退避。
      if (epoch > 0 && !retry.constructFailed && retry.resetEpoch !== epoch) {
        retry.at = 0;
        retry.resetEpoch = epoch;
      }
    }
  }

  schedule(update, routes, now) {
    clearTimeout(this.timer);
    if (this.readyState === 2 || globalThis.document?.hidden) return;
    const deadlines = routes.map(route => Math.max(this.retries.get(route.origin)?.at || 0, health(route).retryAt)).filter(at => at > now);
    if (deadlines.length) this.timer = setTimeout(update, Math.max(1, Math.min(...deadlines) - now));
  }

  close() {
    this.readyState = 2;
    clearTimeout(this.timer);
    this.retries.clear();
  }
}

export function createChannelEventStream() {
  const sockets = new Map();
  const supervisor = new ConnectionSupervisor();
  const retries = supervisor.retries;
  let closed = false,
    gapTimer = null,
    offlineTimer = null,
    recovering = false,
    recoveryController = null;
  let explicitOffline = false;
  let explicitOfflineAt = 0;
  const network = createStreamNetworkGuard();
  let lastWakeReason = "";
  let lastWakeAt = 0;
  let pingSequence = 0;
  let networkEpoch = 0;
  let lastOpenStreamReady = false;
  // 用户需要看到断开与恢复经过；只记连接转换，不记录帧正文或每次心跳，不改变原有重试间隔。
  const diagnostic = (name, entry, fields = {}) =>
    recordDiagnostic(name, {
      ...diagnosticLocation(new URL("/api/events/ws", entry.origin).href),
      requestId: entry.requestId,
      readyState: supervisor.readyState,
      online: globalThis.navigator?.onLine !== false,
      visible: !globalThis.document?.hidden,
      ...fields,
    });
  const clearPingTimer = (entry, { resetPendingSent = false } = {}) => {
    if (entry?.pingTimer != null) {
      clearTimeout(entry.pingTimer);
      entry.pingTimer = null;
    }
    if (entry) entry.pingDeadlineAt = 0;
    if (entry?.pingDeferTimer != null) {
      clearTimeout(entry.pingDeferTimer);
      entry.pingDeferTimer = null;
    }
    if (resetPendingSent && entry) {
      entry.pendingPingSentAt = 0;
    }
  };
  // 按线路实测延迟自适应放宽 ping 探活超时：
  // 正常低延迟网络（<=750ms）保持原有 2.5s/3s 快速切半开死链；
  // 高延迟但仍连通的线路（如跨代理或弱网 3~6s RTT）按 2×RTT+1s 弹性放宽并封顶 12s，避免主动误杀存活 WS 引发重连雪崩。
  const adaptivePingTimeoutMs = (entry, baseTimeoutMs) => {
    const measurement = channelMeasurements.find(item => item.origin === entry?.origin && item.status === "ready");
    const measurementMs = Number.isFinite(measurement?.milliseconds) && measurement.milliseconds > 0 ? measurement.milliseconds : 0;
    const pongMs = Number.isFinite(entry?.lastPongRttMs) && entry.lastPongRttMs > 0 ? entry.lastPongRttMs : 0;
    const openMs = pongMs > 0 ? 0 : Number.isFinite(entry?.lastOpenDurationMs) && entry.lastOpenDurationMs > 0 ? entry.lastOpenDurationMs : 0;
    const observedRttMs = Math.max(0, measurementMs, pongMs || openMs);
    if (observedRttMs <= 0) return baseTimeoutMs;
    return Math.min(WS_PING_MAX_TIMEOUT_MS, Math.max(baseTimeoutMs, Math.ceil(observedRttMs * 2 + 1000)));
  };
  const clearOfflineDebounce = () => {
    if (offlineTimer != null) {
      clearTimeout(offlineTimer);
      offlineTimer = null;
    }
  };
  // 主动轻量 ping/pong 探活：仅在服务端宣告 pingSupported 后启用，避免误杀旧版服务端；
  // 严格遵守单连接 1000ms 最小发包间隔（远宽于服务端 250ms 节流），若短于间隔则延迟补发并从实际发包起算 timeoutMs，
  // 杜绝 500ms 内重复切网事件触发服务端节流静默丢包进而误杀健康连接。
  const probeSocketAlive = (entry, reason = "heartbeat", timeoutMs = WS_PING_TIMEOUT_MS) => {
    if (closed || !entry || !entry.socket || !entry.active || !entry.supportsPing) return false;
    const socket = entry.socket;
    if (typeof socket.send !== "function" || (socket.readyState !== undefined && socket.readyState !== 1)) return false;
    const now = Date.now();
    const armPingTimeout = deadlineMs => {
      clearTimeout(entry.pingTimer);
      entry.pingDeadlineAt = now + deadlineMs;
      entry.pingTimer = setTimeout(() => {
        entry.pingTimer = null;
        entry.pingDeadlineAt = 0;
        entry.pendingPingSentAt = 0;
        if (closed || entry.socket !== socket || globalThis.document?.hidden) return;
        diagnostic("socket.timeout", entry, {
          reason: "socket-idle-timeout",
          phase: "failure",
          durationMs: Math.max(0, Date.now() - (entry.activity || Date.now())),
        });
        fail(entry, "socket-idle-timeout");
      }, deadlineMs);
    };
    // 若已有慢心跳 ping 在途，但切网后新测速已恢复低延迟（新截止时刻显著早于旧长定时器），立即收紧超时而不重复发包触发节流。
    if (entry.pingTimer != null) {
      const tightenedMs = adaptivePingTimeoutMs(entry, timeoutMs);
      if (entry.pingDeadlineAt > 0 && now + tightenedMs + 50 < entry.pingDeadlineAt) {
        armPingTimeout(tightenedMs);
      }
      return true;
    }
    if (entry.pingDeferTimer != null) return true;
    const sinceLastPing = entry.lastPingAt ? now - entry.lastPingAt : Infinity;
    if (sinceLastPing >= 0 && sinceLastPing < WS_PING_MIN_INTERVAL_MS) {
      entry.pingDeferTimer = setTimeout(() => {
        entry.pingDeferTimer = null;
        if (closed || entry.socket !== socket || !entry.active) return;
        probeSocketAlive(entry, reason, timeoutMs);
      }, WS_PING_MIN_INTERVAL_MS - sinceLastPing);
      return true;
    }
    entry.lastPingAt = now;
    entry.pendingPingSentAt = now;
    const id = `p${++pingSequence}`;
    try {
      socket.send(JSON.stringify({ type: "ping", id }));
    } catch {
      entry.pendingPingSentAt = 0;
      fail(entry, "network-error");
      return false;
    }
    armPingTimeout(adaptivePingTimeoutMs(entry, timeoutMs));
    return true;
  };
  const merger = new ChannelEventMerger(
    event => {
      handleRemoteChannelEvent(event);
      stream.onmessage?.({ data: JSON.stringify(event) });
    },
    () => {
      if (!gapTimer)
        gapTimer = setTimeout(() => {
          gapTimer = null;
          void recover();
        }, 200);
    },
  );
  const stream = {
    transport: "fallback",
    onopen: null,
    onmessage: null,
    onerror: null,
    onfluctuation: null,
    oncursor: null,
    get readyState() {
      return supervisor.readyState;
    },
    // 返回当前活跃 WS 最近一次收到服务端下行帧/打开的时间戳，供上层会话轮询在 WS 活跃期降频。
    get lastActivityAt() {
      let latest = 0;
      for (const entry of sockets.values()) {
        if (entry.active && entry.activity > latest) latest = entry.activity;
      }
      return latest;
    },
    // 仅当本次活跃连接已收到同 epoch 且无 reset/gap 的 remote/streamReady，才认定增量游标连续可免全量重刷。
    get hasContinuousCursor() {
      return Boolean(lastOpenStreamReady && merger.continuous && merger.pending.size === 0);
    },
    noteResume() {
      if (closed) return;
      if (globalThis.navigator?.onLine !== false) explicitOffline = false;
      clearOfflineDebounce();
      const now = Date.now();
      for (const entry of sockets.values()) {
        syncEntryClock(entry, now);
        entry.lastWatch = now;
        entry.graceUntil = Math.max(entry.graceUntil || 0, now + 20000);
      }
      update();
    },
    // 用户要求优化手机端 Wi-Fi 切换与短时波动网络探测：
    // 收到切网/恢复信号时总是先清除 explicitOffline 与离线防抖（避免原生断网恢复后永久卡死），
    // 对已打开连接优先发 2.5s 轻量 ping 验活；当调用方紧接着发起 HTTP recoveryProbe 时传 deferOpen:true
    // 交由恢复探测结束后的 resume-open 建连，避免双次握手；真实网络变更可提前唤醒一次。
    noteNetworkChange({ reason = "route-change", online = browserNetworkAvailable(), explicit = true, immediate = false, deferOpen = false } = {}) {
      if (closed) return;
      if (!online) {
        network.reset();
        if (explicit) {
          explicitOffline = true;
          explicitOfflineAt = Date.now();
        }
        if (immediate) {
          teardownOfflineSockets(reason);
        } else {
          scheduleOfflineTeardown(reason, { explicit });
        }
        return;
      }
      if (!network.restore(reason, explicitOffline, offlineTimer != null)) return;
      explicitOffline = false;
      explicitOfflineAt = 0;
      clearOfflineDebounce();
      const now = Date.now();
      const realSwitch = reason === "online" || reason === "route-change";
      const resumeOpen = reason === "resume-open";
      // 单次 window.online 会同时驱动 channels.js handleOnline() 与微任务中的 probeConnectionRecovery(deferOpen:true)；
      // 300ms 内同 reason 去重不再二次递增 networkEpoch，防止重复通知退役新握手。
      const duplicateSameReasonWake = realSwitch && lastWakeReason === reason && now >= lastWakeAt && now - lastWakeAt < 300;
      if (realSwitch && !duplicateSameReasonWake) {
        networkEpoch++;
        lastWakeReason = reason;
        lastWakeAt = now;
      }
      const hasActiveSocket = [...sockets.values()].some(entry => entry.active && entry.socket);
      if ((realSwitch || resumeOpen) && !hasActiveSocket && !deferOpen) {
        supervisor.wake(networkEpoch);
      }
      for (const entry of sockets.values()) {
        syncEntryClock(entry, now);
        entry.lastWatch = now;
        if (!resumeOpen && entry.socket && entry.active) {
          probeSocketAlive(entry, reason, WS_NETWORK_CHANGE_PING_TIMEOUT_MS);
        } else if ((realSwitch || resumeOpen) && !deferOpen && entry.socket && !entry.active && (entry.networkEpoch || 0) < networkEpoch) {
          dispose(entry, "replace");
          entry.socket = null;
        }
      }
      if (!deferOpen) update();
    },
    close() {
      if (closed) return;
      closed = true;
      supervisor.close();
      clearOfflineDebounce();
      clearTimeout(gapTimer);
      recoveryController?.abort();
      listeners.delete(update);
      globalThis.removeEventListener?.("online", handleOnline);
      globalThis.removeEventListener?.("offline", offline);
      globalThis.removeEventListener?.("pagehide", stream.close);
      globalThis.document?.removeEventListener("visibilitychange", resume);
      for (const entry of sockets.values()) dispose(entry);
      sockets.clear();
    },
  };
  let stalledReplays = 0;
  async function recover() {
    if (closed || recovering || !merger.epoch) return;
    recovering = true;
    const previous = merger.query();
    const controller = (recoveryController = new AbortController());
    const timer = setTimeout(() => controller.abort(new DOMException("事件补读超时", "TimeoutError")), 10000);
    try {
      const value = await requestRemote(
        `/api/channel-events${merger.query()}`,
        { method: "GET", credentials: "same-origin", signal: controller.signal },
        async response => {
          if (!response.ok) throw new Error("事件补读失败");
          return response.json();
        },
      );
      if (!closed && previous === merger.query()) {
        // 只有新 WS 握手可切换代次。补读撞上重启、过期线路或非法信封时只通知窗口核对快照。
        if (value?.method !== "remote/streamReady" || value.channelEpoch !== merger.epoch || !merger.accept(value)) merger.requireSnapshot();
      }
    } catch {
      if (!closed && previous === merger.query()) merger.requireSnapshot();
    } finally {
      clearTimeout(timer);
      recovering = false;
      if (recoveryController === controller) recoveryController = null;
      // 同一游标补读两次仍未前进时切换快照，避免 1 秒定时器无限请求同一段日志。
      stalledReplays = merger.pending.size && previous === merger.query() ? stalledReplays + 1 : 0;
      if (!closed && stalledReplays >= 2) {
        stalledReplays = 0;
        merger.requireSnapshot();
      }
      if (!closed && merger.pending.size && !gapTimer)
        gapTimer = setTimeout(() => {
          gapTimer = null;
          void recover();
        }, 1000);
    }
  }
  function dispose(entry, reason = "cancelled", { markChannelFault = false } = {}) {
    clearInterval(entry.watch);
    clearPingTimer(entry, { resetPendingSent: true });
    entry.active = false;
    entry.supportsPing = false;
    if (activeRpcChannel && entry.socket && activeRpcChannel.socket === entry.socket) {
      const stale = activeRpcChannel;
      activeRpcChannel = null;
      rejectRpcPending(stale, `WS 读通道已关闭（${reason}）`, { markChannelFault });
    }
    if (entry.socket) {
      diagnostic("socket.dispose", entry, { reason, phase: "close" });
      entry.socket.onopen = entry.socket.onmessage = entry.socket.onerror = entry.socket.onclose = null;
      try {
        entry.socket.close();
      } catch {}
      // 立刻清零 entry.socket，防止 route-change 后仍在异步解压的旧二进制 gzip 帧绕过 entry.socket !== socket 守卫复活已关闭连接。
      entry.socket = null;
    }
  }
  function syncEntryClock(entry, now) {
    // 同步清理已过期的顶层可见宽限，防止长时间无 RPC 后突遇 NTP 大幅回拨复活陈旧宽限。
    visibleResumeGraceUntil(now);
    // 正常到期后立即清零；宽限期内遭遇 NTP 回拨（entry.graceUntil > now + 20000）时钳位到 now + 20000，
    // 既防止唤醒 1s 后小幅 NTP 回拨直接清零宽限误杀健康 WS，又彻底封顶杜绝 Δ+20s 死链失明。
    if (entry.graceUntil && now >= entry.graceUntil) entry.graceUntil = 0;
    if (entry.graceUntil > now + 20000) entry.graceUntil = now + 20000;
    if (entry.lastWatch > now) entry.lastWatch = now;
    if (entry.activity > now) {
      entry.activity = now;
      if (activeRpcChannel?.socket === entry.socket) activeRpcChannel.lastActivityAt = now;
    }
    if (entry.lastWatch && now - entry.lastWatch > 15000) {
      entry.graceUntil = Math.max(entry.graceUntil || 0, now + 20000);
      entry.lastWatch = now;
    }
  }
  function connected(entry, route) {
    if (!entry.active)
      diagnostic("socket.ready", entry, {
        phase: "ready",
        durationMs: Math.max(0, Date.now() - entry.startedAt),
      });
    entry.active = true;
    if (entry.socket && entry.verified) {
      if (activeRpcChannel && activeRpcChannel.socket !== entry.socket) {
        const previous = activeRpcChannel;
        activeRpcChannel = null;
        rejectRpcPending(previous, "WS 读通道已切换线路", { markChannelFault: false });
      }
      if (!activeRpcChannel) {
        const channelSocket = entry.socket;
        activeRpcChannel = {
          socket: channelSocket,
          pending: new Map(),
          origin: entry.origin,
          secondary: Boolean(route?.token),
          lastActivityAt: entry.activity || Date.now(),
          activitySeq: 0,
          supportsPing: () => Boolean(entry.supportsPing),
          probeAlive: (reason = "heartbeat", timeoutMs = WS_PING_TIMEOUT_MS) => entry.socket === channelSocket && probeSocketAlive(entry, reason, timeoutMs),
          getGraceUntil: (now = Date.now()) => {
            syncEntryClock(entry, now);
            return entry.graceUntil || 0;
          },
          onStall: reason => {
            if (!closed && entry.socket === channelSocket) {
              diagnostic("socket.timeout", entry, {
                reason,
                phase: "failure",
                durationMs: Math.max(0, Date.now() - (entry.activity || Date.now())),
              });
              fail(entry, reason);
            }
          },
        };
      } else {
        activeRpcChannel.origin = entry.origin;
        activeRpcChannel.secondary = Boolean(route?.token);
        activeRpcChannel.lastActivityAt = entry.activity || Date.now();
      }
    }
    if (route) healthyRoute(route, entry.sequence);
    supervisor.ready(entry, stream, diagnostic);
  }
  function open(entry) {
    const route = routes().find(route => route.origin === entry.origin);
    if (!route) return;
    // 旧的 HTTP 成功证据不能绕过当前离线守卫。
    if (closed || explicitOffline || !network.available() || globalThis.document?.hidden || !sockets.has(entry.origin)) return;
    const expectedServer = route.token ? configuration.serverId : null;
    const url = new URL(`/api/events/ws${merger.query()}`, entry.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    entry.requestId = newDiagnosticRequestId("ws");
    entry.startedAt = Date.now();
    entry.networkEpoch = networkEpoch;
    entry.readyAt = null;
    lastOpenStreamReady = false;
    if (entry.requestId) url.searchParams.set("diag", entry.requestId);
    if (typeof DecompressionStream === "function") url.searchParams.set("bin", "1");
    diagnostic("socket.connect", entry, {
      phase: "request",
      attempt: Math.min(10000, (retries.get(entry.origin)?.failures || 0) + 1),
    });
    entry.sequence = ++routeRequestSequence;
    let socket;
    try {
      socket = route.token ? new WebSocket(url, ["elves-channel-v1", `codex-channel.${route.token}`]) : new WebSocket(url);
    } catch (error) {
      diagnostic("socket.error", entry, { phase: "failure", errorType: error?.name, reason: "network-error" });
      fail(entry, "network-error", { constructFailed: true });
      return;
    }
    try {
      socket.binaryType = "arraybuffer";
    } catch {}
    const socketDiagnostic = { origin: entry.origin, requestId: entry.requestId };
    const socketStartedAt = entry.startedAt;
    const closedSocket = event =>
      diagnostic("socket.closed", socketDiagnostic, {
        phase: "close",
        closeCode: event.code,
        wasClean: event.wasClean,
        durationMs: Math.max(0, Date.now() - socketStartedAt),
      });
    // fail() 会移除业务回调；保留一次性关闭观察才能拿到 error 之后的实际 close code。
    socket.addEventListener?.("close", closedSocket, { once: true });
    entry.socket = socket;
    entry.active = false;
    entry.verified = false;
    entry.supportsPing = false;
    entry.lastOpenDurationMs = 0;
    entry.lastPongRttMs = 0;
    entry.pendingPingSentAt = 0;
    entry.activity = entry.lastWatch = Date.now();
    entry.graceUntil = 0;
    entry.watch = setInterval(() => {
      if (closed || entry.socket !== socket || globalThis.document?.hidden) return;
      const now = Date.now();
      syncEntryClock(entry, now);
      entry.lastWatch = now;
      if (now >= entry.graceUntil) {
        if (now - entry.activity > (entry.active ? WS_IDLE_FALLBACK_TIMEOUT_MS : WS_OPEN_TIMEOUT_MS)) {
          const reason = entry.active ? "socket-idle-timeout" : "socket-open-timeout";
          diagnostic("socket.timeout", entry, { reason, phase: "failure", durationMs: now - entry.activity });
          fail(entry, reason);
          return;
        }
        if (entry.active && entry.supportsPing && now - entry.activity >= WS_PING_IDLE_TRIGGER_MS) {
          probeSocketAlive(entry, "heartbeat", WS_PING_TIMEOUT_MS);
        }
      }
    }, 5000);
    socket.onopen = () => {
      if (closed || entry.socket !== socket) return;
      const now = Date.now();
      entry.activity = now;
      entry.lastOpenDurationMs = Math.max(0, now - entry.startedAt);
      diagnostic("socket.open", entry, { phase: "open", durationMs: entry.lastOpenDurationMs });
    };
    // 按连接串行化二进制 gzip 帧的异步解压队列：纯文本且无在途解压时走同步快路径，
    // 一旦有二进制帧在途则严格按 FIFO 依次投递后续文本/二进制帧，杜绝乱序超车。
    let decodeChain = Promise.resolve();
    let decodePending = 0;
    const deliverEvent = event => {
      if (event?.method === "remote/unauthorized") {
        // 主通道可能在握手前已撤权；次通道身份失效只淘汰该线路，不能重置整台设备。
        if (route.token) fail(entry, "handshake-invalid");
        else stream.onmessage?.({ data: JSON.stringify(event) });
        return;
      }
      // 主次通道都等 Harness 的 streamReady，不能把 TCP 升级、心跳或 HTTP 成功当作授权事件流就绪。
      if (!entry.verified || event?.method === "remote/streamReady") {
        if (event?.method !== "remote/streamReady" || (route.token && event.channelEpoch !== expectedServer) || !merger.accept(event)) {
          diagnostic("socket.error", entry, { phase: "failure", reason: "handshake-invalid" });
          fail(entry, "handshake-invalid");
          return;
        }
        // 回放撤权或配置变更可同步关闭原流，不能再把被替换的 socket 报为在线。
        if (closed || entry.socket !== socket) return;
        entry.verified = true;
        if (event.pingSupported === true) entry.supportsPing = true;
        lastOpenStreamReady = true;
        stream.oncursor?.({ continuous: stream.hasContinuousCursor });
        connected(entry, route);
        return;
      }
      if (event?.method === "remote/pong") {
        entry.supportsPing = true;
        if (entry.pendingPingSentAt > 0) {
          entry.lastPongRttMs = Math.max(0, Date.now() - entry.pendingPingSentAt);
          entry.pendingPingSentAt = 0;
        }
        return;
      }
      if (event?.method === "remote/rpcResult" && typeof event.id === "string") {
        if (activeRpcChannel?.socket === socket) {
          const pending = activeRpcChannel.pending.get(event.id);
          if (pending) {
            activeRpcChannel.pending.delete(event.id);
            pending.clearTimer?.();
            if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
            pending.resolve({
              ...event,
              origin: activeRpcChannel.origin,
              secondaryChannel: activeRpcChannel.secondary,
            });
          }
        }
        return;
      }
      merger.accept(event);
    };
    socket.onmessage = message => {
      if (closed || entry.socket !== socket) return;
      clearPingTimer(entry);
      entry.activity = Date.now();
      if (activeRpcChannel?.socket === socket) {
        activeRpcChannel.lastActivityAt = entry.activity;
        activeRpcChannel.activitySeq++;
      }
      const rawData = message.data;
      if (typeof rawData === "string" && decodePending === 0) {
        let event;
        try {
          event = JSON.parse(rawData);
        } catch {
          if (entry.verified) merger.accept({ method: "remote/resync" });
          else fail(entry, "handshake-invalid");
          return;
        }
        deliverEvent(event);
        return;
      }
      decodePending++;
      decodeChain = decodeChain
        .then(async () => {
          if (closed || entry.socket !== socket) return;
          let event;
          try {
            event = typeof rawData === "string" ? JSON.parse(rawData) : await decodeWsBinaryJsonFrame(rawData);
          } catch {
            if (typeof rawData === "string" && !closed && entry.socket === socket) {
              if (entry.verified) merger.accept({ method: "remote/resync" });
              else fail(entry, "handshake-invalid");
            } else if (!closed && entry.socket === socket) {
              diagnostic("socket.error", entry, { phase: "failure", reason: "binary-frame-invalid" });
              fail(entry, "binary-frame-invalid");
            }
            return;
          }
          if (closed || entry.socket !== socket) return;
          // 与纯文本快路径一致：仅协议解码失败触发 binary-frame-invalid 断链，业务监听异常不得误拆健康 WS。
          deliverEvent(event);
        })
        .catch(() => {
          if (!closed && entry.socket === socket) merger.accept({ method: "remote/resync" });
        })
        .finally(() => {
          decodePending--;
        });
    };
    socket.onerror = () => {
      if (entry.socket !== socket) return;
      diagnostic("socket.error", entry, { phase: "failure", reason: "network-error" });
      fail(entry);
    };
    socket.onclose = event => {
      if (!socket.addEventListener) closedSocket(event);
      if (entry.socket === socket) fail(entry);
    };
  }
  function fail(entry, reason = "network-error", { constructFailed = false } = {}) {
    const retry = supervisor.failed(entry, constructFailed);
    dispose(entry, reason, { markChannelFault: true });
    entry.socket = null;
    entry.active = false;
    diagnostic("socket.retry", entry, { phase: "retry", reason, ...retry });
    if (!closed && ![...sockets.values()].some(entry => entry.active)) {
      supervisor.interrupted(stream);
    }
    update();
  }
  function teardownOfflineSockets(reason = "offline") {
    if (closed) return;
    clearOfflineDebounce();
    const hadSocketOrOpen = supervisor.readyState === 1 || [...sockets.values()].some(entry => entry.socket);
    for (const entry of sockets.values()) {
      dispose(entry, "offline");
      entry.socket = null;
      entry.active = false;
    }
    if (hadSocketOrOpen) supervisor.interrupted(stream, reason);
  }
  // 手机端 Wi-Fi 切换常产生 200ms～1s 的瞬时 offline 抖动；先发波动信号并防抖 1.2s，
  // 期间若恢复 online 则免于粗暴拆掉可能仍存活的底层连接，持续离线再真正拆除 socket；
  // 外部显式断网通知（如 Android 原生无活跃网络）记为 explicitOffline，防抖到期不被滞后的 navigator.onLine=true 反转。
  function scheduleOfflineTeardown(reason = "offline", { explicit = false } = {}) {
    if (closed) return;
    if (explicit) explicitOffline = true;
    stream.onfluctuation?.({ reason });
    if (offlineTimer != null) return;
    offlineTimer = setTimeout(() => {
      offlineTimer = null;
      if (closed) return;
      if (!explicitOffline && globalThis.navigator?.onLine !== false) {
        stream.noteNetworkChange({ reason: "online", online: true });
        return;
      }
      teardownOfflineSockets(reason);
    }, WS_OFFLINE_DEBOUNCE_MS);
  }
  function offline() {
    if (usesLoopbackTransport()) return;
    // 刚由原生/HTTP 在 1500ms 内确立权威在线覆盖（navigator.onLine 滞后为 false）时，
    // 滞后到达的旧 Wi-Fi window.offline 不得立刻抹除该覆盖并拆毁新 5G 连接，改为对存活连接 ping 验活。
    if (network.protected()) {
      for (const entry of sockets.values()) {
        if (entry.socket && entry.active) probeSocketAlive(entry, "route-change", WS_NETWORK_CHANGE_PING_TIMEOUT_MS);
      }
      return;
    }
    network.reset();
    scheduleOfflineTeardown("offline");
  }
  function resume() {
    if (closed) return;
    if (globalThis.document?.hidden) {
      clearTimeout(supervisor.timer);
      return;
    }
    // 与 events-client.js restore() 对齐：切后台期间已离线再切回前台时，绝不给死链续期 20s 宽限，
    // 立即拆除陈旧连接并将 readyState 归零，防止界面假在线复活与 Read-Over-WS 长挂。
    if (explicitOffline || !network.available()) {
      teardownOfflineSockets("offline");
      return;
    }
    const now = Date.now();
    for (const entry of sockets.values()) {
      syncEntryClock(entry, now);
      entry.lastWatch = now;
      entry.graceUntil = Math.max(entry.graceUntil || 0, now + 20000);
      diagnostic("socket.resume", entry, { phase: "resume", reason: "visibility", delayMs: 20000 });
    }
    update();
  }
  function update() {
    if (closed) return;
    const now = Date.now();
    const eligible = routes().filter(route => supportsRequest(route, "/api/events/ws", "GET"));
    const candidates = orderedRoutes(eligible, channelMeasurements, { allowCooldownProbe: true }).filter(route => (retries.get(route.origin)?.at || 0) <= now);
    const current = candidates.find(route => sockets.get(route.origin)?.active);
    let selected = candidates[0];
    // HTTP 失败或限流只限制新请求，不拆已授权线路上的实时连接或在途握手。真正断流由 WS 自身的错误和心跳判定。
    const existing = eligible.find(route => sockets.get(route.origin)?.socket);
    if (existing && (health(existing).retryAt > now || channelMeasurements.some(m => m.origin === existing.origin && m.status === "unavailable"))) {
      selected = existing;
    } else if (current && selected && current.origin !== selected.origin) {
      const currentRtt = current.measurement?.milliseconds,
        nextRtt = selected.measurement?.milliseconds;
      if (Number.isFinite(currentRtt) && Number.isFinite(nextRtt) && currentRtt - nextRtt < Math.max(150, currentRtt * 0.2)) selected = current;
    }
    const available = selected ? [selected] : [];
    for (const [origin, entry] of sockets)
      if (!available.some(route => route.origin === origin)) {
        // 仅当旧线路本身已处于不可用/退避态时才归因故障；主通道更快的健康切线不得误标脏次通道。
        const originFaulted =
          channelMeasurements.some(item => item.origin === origin && item.status === "unavailable") ||
          health(entry).retryAt > now ||
          (retries.get(origin)?.at || 0) > now;
        dispose(entry, "route-change", { markChannelFault: originFaulted });
        sockets.delete(origin);
      }
    if (supervisor.readyState === 1 && ![...sockets.values()].some(entry => entry.active)) {
      supervisor.interrupted(stream);
    }
    // 小幅延迟抖动保留已有连接；明确故障或明显更快的线路才接替。
    for (const route of available) {
      if (!sockets.has(route.origin)) sockets.set(route.origin, { origin: route.origin });
      const entry = sockets.get(route.origin);
      // 同代握手只能由超时、真实切网或 socket 错误退役，不能被其他窗口的 HTTP 快探打断。
      if (!entry.socket) open(entry);
    }
    supervisor.schedule(update, eligible, now);
  }
  function handleOnline() {
    notifyStreamOnlineIfNotGuarded({ inactive: closed, explicitOffline, explicitOfflineAt, stream });
  }
  listeners.add(update);
  globalThis.addEventListener?.("online", handleOnline);
  globalThis.addEventListener?.("offline", offline);
  globalThis.addEventListener?.("pagehide", stream.close);
  globalThis.document?.addEventListener("visibilitychange", resume);
  // Let the caller install callbacks before any synchronous mocked socket events.
  queueMicrotask(update);
  return stream;
}
