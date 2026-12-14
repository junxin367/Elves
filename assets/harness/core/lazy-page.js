// 按需页面与延迟模块加载器：将设置、定时任务、远程会话、提示词优化设置等二级功能从首屏静态依赖中剥离，
// 首次进入前经普通 GET 预检验证整棵延迟模块子图全部可达（且经 SW 落盘进 CacheStorage），
// 离线/弱网下绝不提前调用 import() 污染浏览器 ES Module Map；重试带有限 ?retry= 并在超限后提供刷新兜底。

import { createButton } from "../ui/button.js";
import { element } from "../ui/dom.js";
import { notice } from "../ui/notice.js";

const MAX_DEFERRED_MODULE_RETRIES = 3;
const moduleCache = new Map();
const moduleRetryCounts = new Map();
const inflightLoads = new Map();
const reachableDepPaths = new Set();

// 设置页静态依赖的延迟子模块集合（与 sw.js deferredResourcePaths 保持一致），
// 通过 GET 预热校验整棵依赖子图全部可达后再 import()，防止离线/弱网下子模块污染浏览器 Module Map。
export const SETTINGS_PAGE_PRELOAD_DEPS = Object.freeze([
  "/features/appearance/dialog.js",
  "/features/settings/conversation-naming.js",
  "/features/settings/remote-settings.js",
  "/features/settings/instance-api-settings.js",
  "/features/settings/instance-settings-cache.js",
  "/features/settings/instance-settings.js",
  "/features/settings/extension-matrix-model.js",
  "/features/settings/extension-modals-common.js",
  "/features/settings/extension-settings-shell.js",
  "/features/settings/mcp-header-model.js",
  "/features/settings/mcp-modals.js",
  "/features/settings/mcp-settings.js",
  "/features/settings/skills-header-model.js",
  "/features/settings/skills-modals.js",
  "/features/settings/skills-settings.js",
  "/ui/checkbox.js",
]);

const JS_MIME_PATTERN = /^(?:text|application)\/(?:x-)?javascript\b|^application\/ecmascript\b/i;

function canPrefetchInBrowser() {
  return typeof fetch === "function" && typeof location === "object" && /^https?:$/i.test(String(location?.protocol || ""));
}

function isSameOriginUrl(url) {
  if (!url) return true;
  try {
    return new URL(url, location.href).origin === location.origin;
  } catch {
    return false;
  }
}

async function ensureDepsReachable(preloadDeps) {
  if (!Array.isArray(preloadDeps) || !preloadDeps.length || !canPrefetchInBrowser()) return;
  const pending = preloadDeps.filter(path => !reachableDepPaths.has(path));
  if (!pending.length) return;
  const results = await Promise.all(
    pending.map(async path => {
      let response;
      try {
        // 严禁跨源或登录门户 302 重定向伪装成脚本 200，避免后续 import() 永久污染 ES Module Map。
        response = await fetch(path, { credentials: "same-origin", redirect: "error" });
      } catch {
        return { path, ok: false, reason: "网络未连接或请求被拦截" };
      }
      if (!response?.ok || response.redirected || response.type === "opaque" || response.type === "opaqueredirect" || !isSameOriginUrl(response.url)) {
        return { path, ok: false, reason: `HTTP ${response?.status || "redirect"}` };
      }
      const contentType = String(response.headers?.get?.("content-type") || "").trim();
      if (!JS_MIME_PATTERN.test(contentType)) {
        return { path, ok: false, reason: "响应类型非 JavaScript" };
      }
      // 消费完响应体，确保 SW / HTTP 缓存完整提交后再交给原生 ESM loader 读取。
      try {
        await response.arrayBuffer();
      } catch {
        return { path, ok: false, reason: "读取中断" };
      }
      reachableDepPaths.add(path);
      return { path, ok: true };
    }),
  );
  const failed = results.find(item => !item.ok);
  if (failed) {
    throw new Error(`页面模块暂不可用（${failed.reason}），请检查网络后重试。`);
  }
}

export function loadDeferredModule(cacheKey, loadModule, { preloadDeps = [] } = {}) {
  const cached = moduleCache.get(cacheKey);
  if (cached) return Promise.resolve(cached);
  const existing = inflightLoads.get(cacheKey);
  if (existing) return existing;
  const retryCount = moduleRetryCounts.get(cacheKey) || 0;
  // 严格强制有限重试上限，防止反复关闭重开或右键点击持续向 Module Map 灌注 ?retry=4,5,6... 条目。
  if (retryCount >= MAX_DEFERRED_MODULE_RETRIES) {
    const error = new Error("页面模块多次加载失败，请刷新页面后重试。");
    error.code = "DEFERRED_MODULE_RETRY_EXHAUSTED";
    return Promise.reject(error);
  }
  const request = (async () => {
    await ensureDepsReachable(preloadDeps);
    try {
      const mod = await loadModule(retryCount);
      moduleCache.set(cacheKey, mod);
      moduleRetryCounts.delete(cacheKey);
      return mod;
    } catch (error) {
      // 仅在真正触碰 import() 且失败时递增 retry 计数（供后续绕过入口 Module Map 缓存），同时清除已标可达缓存以防陈旧。
      for (const path of preloadDeps) reachableDepPaths.delete(path);
      moduleRetryCounts.set(cacheKey, retryCount + 1);
      throw error;
    }
  })().finally(() => {
    if (inflightLoads.get(cacheKey) === request) inflightLoads.delete(cacheKey);
  });
  inflightLoads.set(cacheKey, request);
  return request;
}

export function createPendingBackListener({ isBlocked, onBack, requiredKey = null }) {
  return event => {
    if (isBlocked() || event.defaultPrevented) return;
    if (requiredKey !== null && event.key !== requiredKey) return;
    if (typeof onBack !== "function") return;
    event.preventDefault();
    event.stopImmediatePropagation?.();
    onBack();
  };
}

export function mountLazyPage(container, cacheKey, loadModule, mountLoaded, { loadingText = "正在加载…", onBack = null, preloadDeps = [] } = {}) {
  const cached = moduleCache.get(cacheKey);
  if (cached) {
    return mountLoaded(cached, container);
  }
  let disposed = false;
  let unmount = null;
  let attempt = 0;

  const isPendingBackBlocked = () => disposed || Boolean(unmount);
  const pendingKeyDownListener = createPendingBackListener({
    isBlocked: isPendingBackBlocked,
    onBack,
    requiredKey: "Escape",
  });
  const pendingNativeBackListener = createPendingBackListener({
    isBlocked: isPendingBackBlocked,
    onBack,
  });
  const detachPendingBackListeners = () => {
    if (typeof window === "undefined") return;
    window.removeEventListener("keydown", pendingKeyDownListener, true);
    window.removeEventListener("elves-native-back", pendingNativeBackListener, true);
  };
  if (typeof onBack === "function" && typeof window !== "undefined") {
    window.addEventListener("keydown", pendingKeyDownListener, true);
    window.addEventListener("elves-native-back", pendingNativeBackListener, true);
  }

  const startLoad = () => {
    if (disposed) return;
    const currentAttempt = ++attempt;
    const placeholder = element("div", "initial-loading", loadingText);
    placeholder.setAttribute("role", "status");
    placeholder.setAttribute("aria-live", "polite");
    container.replaceChildren(placeholder);
    void loadDeferredModule(cacheKey, loadModule, { preloadDeps })
      .then(mod => {
        if (disposed || currentAttempt !== attempt) return;
        container.replaceChildren();
        unmount = mountLoaded(mod, container);
        // 仅在真实页面同步挂载成功后再解绑临时返回监听，避免 mountLoaded 抛错进入错误视图后丢失 Esc/系统返回键退出能力。
        detachPendingBackListeners();
      })
      .catch(error => {
        if (disposed || currentAttempt !== attempt) return;
        const importFailures = moduleRetryCounts.get(cacheKey) || 0;
        const exhausted = importFailures >= MAX_DEFERRED_MODULE_RETRIES;
        const message = exhausted ? "页面模块多次加载失败，请刷新页面后重试。" : error?.message || "页面模块加载失败，请重试。";
        const box = element("div", "initial-loading");
        box.setAttribute("role", "alert");
        box.append(element("p", "", message));
        const actions = element("div", "dialog-actions");
        actions.append(
          createButton({
            label: exhausted ? "刷新页面" : "重试",
            variant: "primary",
            size: "sm",
            onClick: () => {
              if (exhausted && typeof location !== "undefined" && typeof location.reload === "function") {
                location.reload();
                return;
              }
              startLoad();
            },
          }),
        );
        if (typeof onBack === "function") {
          actions.append(
            createButton({
              label: "返回",
              variant: "secondary",
              size: "sm",
              onClick: () => onBack(),
            }),
          );
        }
        box.append(actions);
        container.replaceChildren(box);
        notice(message, true);
      });
  };

  startLoad();

  const disposeWrapper = () => {
    if (disposed) return;
    disposed = true;
    attempt++;
    detachPendingBackListeners();
    const dispose = unmount;
    unmount = null;
    if (typeof dispose === "function") dispose();
    else container.replaceChildren();
  };
  // 透传异步挂载后的未保存离开守卫（如定时任务编辑页 confirmLeave），确保首次加载与命中缓存行为完全一致。
  disposeWrapper.confirmLeave = (...args) => (typeof unmount?.confirmLeave === "function" ? unmount.confirmLeave(...args) : true);
  return disposeWrapper;
}
