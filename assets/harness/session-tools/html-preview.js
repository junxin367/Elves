// Elves 本机桌面端 HTML 隔离预览（OPT-018）：
// 仅对服务端已声明 workspaceHtmlPreview 的本机桌面端挂载独立回环隔离源（elves-preview-<40hex>.localhost:<port>）
// 跨源沙箱 <iframe>，跨标签/跨会话按 LRU 最多保活 3 个活跃 iframe，切回被淘汰标签时自动重建，
// 关闭标签、切换授权或页面离开时立即销毁 iframe 并撤销服务端租约。

import { createButton } from "../ui/button.js";
import { element } from "../ui/dom.js";

export const HTML_PREVIEW_MAX_LIVE_IFRAMES = 3;

const HTML_PREVIEW_SANDBOX = "allow-scripts allow-same-origin allow-forms";
const PREVIEW_HOST_PATTERN = /^elves-preview-[a-f0-9]{40}\.localhost$/u;
const liveHtmlPreviews = new Map();

/** 统一识别可预览 HTML 文件扩展名（覆盖 .html / .htm / .xhtml，大小写不敏感）。 */
export function isHtmlFilePath(path) {
  return /\.(?:html?|xhtml)$/iu.test(String(path || ""));
}

/** 校验服务端签发的隔离预览地址，确保仅加载本机 `http://elves-preview-<40hex>.localhost:<port>/preview/...`。 */
export function isValidHtmlPreviewUrl(value) {
  if (typeof value !== "string" || !value) return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "http:" && PREVIEW_HOST_PATTERN.test(parsed.hostname.toLowerCase()) && Boolean(parsed.port) && parsed.pathname.startsWith("/preview/")
    );
  } catch {
    return false;
  }
}

function appendReloadToken(previewUrl, reloadCounter) {
  if (reloadCounter <= 0) return previewUrl;
  const parsed = new URL(previewUrl);
  parsed.searchParams.set("reload", String(reloadCounter));
  return parsed.href;
}

function touchLru(key, entry) {
  liveHtmlPreviews.delete(key);
  liveHtmlPreviews.set(key, entry);
}

function enforceLruBudget(activeKey) {
  let mountedCount = 0;
  for (const item of liveHtmlPreviews.values()) {
    if (item.hasIframe()) mountedCount += 1;
  }
  while (mountedCount > HTML_PREVIEW_MAX_LIVE_IFRAMES) {
    let victim = null;
    for (const [key, item] of liveHtmlPreviews) {
      if (key !== activeKey && item.hasIframe() && !item.isVisible()) {
        victim = item;
        break;
      }
    }
    if (!victim) {
      for (const [key, item] of liveHtmlPreviews) {
        if (key !== activeKey && item.hasIframe()) {
          victim = item;
          break;
        }
      }
    }
    if (!victim) break;
    victim.evictIframe();
    mountedCount -= 1;
  }
}

/**
 * 在文件预览容器内挂载本机隔离源 HTML 预览。
 * 返回可调用的释放函数（兼容 session-files.js 的 releasePreview 约定），并附带 reload / setVisible / closePreview 方法。
 */
export function mountHtmlPreview({
  body,
  request,
  target,
  path,
  title = "HTML 预览",
  initialVisible = true,
  onSwitchToSource = null,
  onOpenBrowser = null,
  onUnauthorized = null,
}) {
  const poolKey = Symbol("html-preview");
  let disposed = false;
  let visible = Boolean(initialVisible);
  let leaseId = "";
  let baseUrl = "";
  let reloadCounter = 0;
  let evicted = false;
  let iframe = null;
  let controller = null;
  let loadEpoch = 0;

  const stage = element("div", "file-preview-stage session-files-html-stage");
  body.replaceChildren(stage);

  function showLoading() {
    stage.replaceChildren(element("div", "file-preview-status", "正在准备 HTML 预览…"));
  }

  function showError(messageText) {
    const box = element("div", "file-preview-status session-files-html-error");
    box.append(element("span", "session-files-html-error-text", messageText || "无法加载 HTML 预览"));
    const actions = element("div", "session-files-html-error-actions");
    actions.append(
      createButton({
        label: "重试",
        variant: "secondary",
        size: "sm",
        onClick: () => void startSession(true),
      }),
    );
    if (typeof onSwitchToSource === "function") {
      actions.append(
        createButton({
          label: "查看源码",
          variant: "secondary",
          size: "sm",
          onClick: () => onSwitchToSource(),
        }),
      );
    }
    if (typeof onOpenBrowser === "function") {
      actions.append(
        createButton({
          label: "浏览器打开",
          variant: "text",
          size: "sm",
          onClick: () => void onOpenBrowser(),
        }),
      );
    }
    box.append(actions);
    stage.replaceChildren(box);
  }

  function detachIframe(keepPlaceholder = false) {
    if (iframe) {
      try {
        iframe.src = "about:blank";
      } catch {}
      iframe.remove();
      iframe = null;
    }
    if (keepPlaceholder && !disposed) {
      stage.replaceChildren(element("div", "file-preview-status", "标签已挂起，切回时自动恢复预览…"));
    }
  }

  function attachIframe() {
    if (disposed || !baseUrl) return;
    detachIframe(false);
    evicted = false;
    const frame = document.createElement("iframe");
    frame.className = "session-files-html-frame";
    // OPT-018：allow-same-origin 仅作用于独立隔离源 elves-preview-<40hex>.localhost:<port>；
    // 明确禁用 allow-modals / allow-top-navigation / allow-downloads，防弹窗阻塞、顶层劫持与静默下载。
    frame.setAttribute("sandbox", HTML_PREVIEW_SANDBOX);
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.title = title;
    frame.src = appendReloadToken(baseUrl, reloadCounter);
    iframe = frame;
    stage.replaceChildren(frame);
    touchLru(poolKey, poolEntry);
    enforceLruBudget(poolKey);
  }

  function revokeLease(idToRevoke, { keepalive = false } = {}) {
    if (!idToRevoke) return;
    const endpoint = `/api/workspace/html-preview-session/${encodeURIComponent(idToRevoke)}`;
    if (keepalive && typeof fetch === "function") {
      try {
        void fetch(endpoint, { method: "DELETE", credentials: "same-origin", keepalive: true }).catch(() => {});
      } catch {}
      return;
    }
    if (typeof request !== "function") return;
    void request(endpoint, { method: "DELETE", credentials: "same-origin", redirect: "error" }, async response => {
      try {
        return await response.json();
      } catch {
        return null;
      }
    }).catch(() => {});
  }

  const poolEntry = {
    isVisible: () => visible,
    hasIframe: () => Boolean(iframe),
    evictIframe: () => {
      evicted = true;
      detachIframe(true);
    },
  };
  liveHtmlPreviews.set(poolKey, poolEntry);

  async function startSession(forceReload = false) {
    if (disposed) return;
    if (!target || typeof path !== "string" || !path) {
      showError("当前会话没有可用的 HTML 预览目标");
      return;
    }
    const epoch = ++loadEpoch;
    controller?.abort();
    controller = new AbortController();
    if (forceReload) reloadCounter += 1;
    detachIframe(false);
    showLoading();
    try {
      const result = await request(
        "/api/workspace/html-preview-session",
        {
          method: "POST",
          credentials: "same-origin",
          redirect: "error",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...target, path }),
        },
        async response => {
          const data = await response.json();
          if (!response.ok || data?.ok !== true) {
            throw Object.assign(new Error(data?.message || data?.error || `HTML 预览初始化失败（HTTP ${response.status}）`), {
              code: response.status,
            });
          }
          return data;
        },
      );
      if (disposed || epoch !== loadEpoch) {
        if (result?.leaseId && result.leaseId !== leaseId) revokeLease(result.leaseId);
        return;
      }
      if (typeof result.leaseId !== "string" || !result.leaseId || !isValidHtmlPreviewUrl(result.url)) {
        throw new Error("服务端返回的 HTML 预览地址无效");
      }
      if (leaseId && leaseId !== result.leaseId) revokeLease(leaseId);
      leaseId = result.leaseId;
      baseUrl = result.url;
      attachIframe();
    } catch (error) {
      if (disposed || epoch !== loadEpoch || error?.name === "AbortError") return;
      if (error?.code === 401) onUnauthorized?.();
      showError(error?.message || "无法加载 HTML 预览");
    }
  }

  function handlePageHide() {
    if (!leaseId) return;
    const id = leaseId;
    leaseId = "";
    revokeLease(id, { keepalive: true });
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", handlePageHide);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    ++loadEpoch;
    controller?.abort();
    controller = null;
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("pagehide", handlePageHide);
    }
    liveHtmlPreviews.delete(poolKey);
    detachIframe(false);
    const id = leaseId;
    leaseId = "";
    baseUrl = "";
    revokeLease(id);
  }

  dispose.reload = () => void startSession(true);
  dispose.setVisible = nextVisible => {
    if (disposed) return;
    visible = Boolean(nextVisible);
    if (visible) {
      touchLru(poolKey, poolEntry);
      if (evicted && baseUrl) attachIframe();
    }
  };
  dispose.closePreview = () => {};

  void startSession(false);
  return dispose;
}
