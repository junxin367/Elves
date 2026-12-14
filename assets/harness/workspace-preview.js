import { activateRemoteChannels, clearRemoteChannels, requestRemote } from "./channels.js";
import {
  safeInlineImageSource,
  closeActiveMediaPreviews,
  fitMediaPreview,
  bindMediaPreviewDismiss,
  mediaPreviewContainsPoint,
  openVideoPreview,
} from "./attachments.js";
import { desktopWindowBridge } from "./platform.js";
import { createButton } from "./ui/button.js";
import { element } from "./ui/dom.js";
import { icon } from "./ui/icons.js";
import { bindImageContextMenu } from "./ui/media-menu.js";
import { activePopup, closePopup } from "./ui/popup.js";
import {
  blockF5Shortcut,
  installInputModalityAndF5Guards,
  installTextContextMenu,
  isKeyboardNavigationKey,
  markPointerModality,
} from "./ui/text-context-menu.js";

const appearanceKey = "elves-preview-appearance";
const colorTokens = new Set([
  "bg",
  "text",
  "text-secondary",
  "accent",
  "on-accent",
  "muted",
  "side",
  "code",
  "hover",
  "line",
  "line-heavy",
  "composer-bg",
  "composer-hover",
  "control-bg",
  "control-hover",
  "menu-divider",
  "tooltip-bg",
  "tooltip-text",
  "warning",
  "warning-text",
  "danger",
  "danger-text",
  "green",
  "green-text",
  "skill",
  "skill-text",
]);
const sizeTokens = new Set(["font-size", "code-font-size", "file-reading-font-size"]);
const fontTokens = new Set(["ui-font-family", "code-font-family", "ui-font-weight", "code-font-weight"]);

export function normalizeWorkspacePreview(value) {
  if (
    !value ||
    typeof value !== "object" ||
    !["file", "change"].includes(value.kind) ||
    typeof value.path !== "string" ||
    !value.path ||
    value.path.length > 32768 ||
    /[\u0000-\u001f\u007f]/u.test(value.path)
  )
    return null;
  const thread = typeof value.threadId === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(value.threadId);
  const project =
    typeof value.projectId === "string" && value.projectId.length > 0 && value.projectId.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value.projectId);
  if (thread === project || (value.threadId != null && !thread) || (value.projectId != null && !project)) return null;
  const result = { kind: value.kind, path: value.path, ...(thread ? { threadId: value.threadId } : { projectId: value.projectId }) };
  if (value.line != null) {
    if (!Number.isSafeInteger(value.line) || value.line < 1 || value.line > 4294967295) return null;
    result.line = value.line;
  }
  if (value.kind === "change") {
    const repository = value.repository ?? "";
    if (
      !["staged", "unstaged", "untracked"].includes(value.section) ||
      typeof repository !== "string" ||
      repository.length > 16384 ||
      /[\\:\u0000-\u001f\u007f]/u.test(repository) ||
      (repository && repository.split("/").some(part => !part || [".", "..", ".git"].includes(part.toLowerCase())))
    )
      return null;
    Object.assign(result, { section: value.section, repository });
  } else if (value.section != null || value.repository != null) return null;
  return result;
}

function publishAppearance() {
  const root = document.documentElement,
    style = getComputedStyle(root);
  const values = Object.fromEntries([...colorTokens, ...sizeTokens, ...fontTokens].map(name => [name, style.getPropertyValue(`--${name}`).trim()]));
  try {
    const snapshot = JSON.stringify({ theme: root.dataset.theme, values });
    if (localStorage.getItem(appearanceKey) !== snapshot) localStorage.setItem(appearanceKey, snapshot);
  } catch {
    /* 不允许保存外观时，独立预览仍可使用默认主题。 */
  }
  if (!publishAppearance.observer && typeof MutationObserver === "function") {
    // 只在首次打开文件窗口后同步已经计算好的主题变量；不复制配色公式，也不把大背景图或访问凭据写入此记录。
    publishAppearance.observer = new MutationObserver(publishAppearance);
    publishAppearance.observer.observe(root, { attributes: true, attributeFilter: ["style", "data-theme"] });
  }
}

export function openWorkspacePreviewWindow(value, session, onError = () => {}) {
  const bridge = desktopWindowBridge("openPreview");
  if (session?.transport !== "desktop" || !bridge) return;
  try {
    const target = normalizeWorkspacePreview(value);
    if (!target) throw new Error("文件预览目标无效。");
    publishAppearance();
    void Promise.resolve(bridge.openPreview(target)).catch(error => onError(String(error?.message || error)));
  } catch (error) {
    onError(error.message || "无法打开文件预览窗口。");
  }
}

function applyAppearance() {
  try {
    const snapshot = JSON.parse(localStorage.getItem(appearanceKey) || "null");
    if (!snapshot || !["light", "dark"].includes(snapshot.theme)) return;
    const root = document.documentElement;
    root.dataset.theme = snapshot.theme;
    root.style.colorScheme = snapshot.theme;
    for (const [name, value] of Object.entries(snapshot.values || {})) {
      if (typeof value !== "string" || value.length > 512 || /[;{}<>\u0000-\u001f]/u.test(value)) continue;
      // 独立预览窗同步界面、代码与文件阅读字号，校验范围与 theme.js（最小 6px、统一上限 fontSizeMax=32px）保持一致。
      const valid = colorTokens.has(name)
        ? CSS.supports("color", value)
        : sizeTokens.has(name)
          ? /^\d+(?:\.\d+)?px$/.test(value) && parseFloat(value) >= 6 && parseFloat(value) <= 32
          : fontTokens.has(name) && CSS.supports(name.endsWith("weight") ? "font-weight" : "font-family", value);
      if (valid) root.style.setProperty(`--${name}`, value);
    }
  } catch {
    /* 损坏的显示缓存不影响授权与文件读取。 */
  }
}

// 主工作区与独立文件预览窗共用的图片灯箱预览器（加载态、15 秒超时守卫、错误缺省态、缩放查看与关闭清理）。
export function openImagePreviewDialog({
  trigger = null,
  image = null,
  src,
  originalSource = src,
  crossOrigin = "",
  loadingDelayMs = 0,
  onBeforeOpen = null,
  onDialogCreated = null,
  onOpen = null,
  onClose = null,
} = {}) {
  if (!src) return;
  const isDiagram = image?.isDiagram === true || image?.classList?.contains?.("mermaid-diagram") === true;
  // 用户要求图片、视频与流程图查看共用同一个顶层媒体预览容器（PC 同文档侧边标签与独立预览窗直接复用），
  // 打开新预览前按 [open] 互斥关闭全部在途媒体弹窗并收起旧弹层。
  if (activePopup) closePopup();
  closeActiveMediaPreviews();
  onBeforeOpen?.();
  const useLoadingState = loadingDelayMs > 0;
  const dialog = element("dialog", useLoadingState ? "image-preview-dialog media-preview-loading" : "image-preview-dialog");
  onDialogCreated?.(dialog);
  dialog.id = "image-preview-dialog";
  dialog.setAttribute("aria-label", image?.alt || "图片预览");
  if (useLoadingState) dialog.setAttribute("aria-busy", "true");
  const panel = element("figure", "image-preview-panel");
  const close = element("button", "image-preview-close");
  close.type = "button";
  close.append(icon("close"));
  close.setAttribute("aria-label", "关闭图片预览");
  close.onclick = () => dialog.close();
  let loading = null;
  if (useLoadingState) {
    loading = element("div", "media-preview-loading-indicator");
    loading.hidden = true;
    const loadingStatus = element("span", "media-preview-loading-label", "正在加载图片…");
    loadingStatus.setAttribute("role", "status");
    const loadingSpinner = element("span", "spinner");
    loadingSpinner.setAttribute("aria-hidden", "true");
    loadingSpinner.append(icon("sessionActive"));
    loadingStatus.prepend(loadingSpinner);
    // 用户要求图片预览加载态不再渲染「取消」按钮（已有点击遮罩/Esc 关闭弹窗能力）；
    // 若长时间读取不到图片，由下方 15 秒超时计时器切入超时说明，避免无限转圈。
    loading.append(loadingStatus);
  }
  // 独立文件预览窗与主页面共用 .image-preview-viewport 与 enableImagePreviewZoom，完整适配整个窗口可视区并支持缩放查看。
  const viewport = element("div", "image-preview-viewport");
  viewport.tabIndex = 0;
  viewport.setAttribute("role", "group");
  // 放大预览视口与独立预览窗均不设原生 title，防止鼠标悬停遮挡画面，缩放说明保留在 aria-label。
  viewport.setAttribute("aria-label", "图片预览，可双指或滚轮缩放、拖动查看，按 0 恢复完整显示");
  const picture = element("img", isDiagram ? "image-preview-image image-preview-diagram" : "image-preview-image");
  picture.alt = image?.alt || "图片预览";
  if (isDiagram) {
    // 固化打开时刻的主题背景底色，避免弹窗打开期间系统自动切主题导致已渲染静态 SVG 前景与背景失配。
    const surfaceBg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
    if (surfaceBg) picture.style.backgroundColor = surfaceBg;
  }
  picture.draggable = false;
  picture.decoding = "async";
  if (crossOrigin) picture.crossOrigin = crossOrigin;
  picture.originalImageSource = originalSource;
  const caption = element("figcaption", "image-preview-caption", image?.alt || "图片");
  // 模态 dialog 会把外部节点置为 inert，右键弹层不能挂到 document.body；留空 host 由 popup.js 挂入当前 dialog 并走 popover top-layer，兼顾可点击与不被裁剪。
  bindImageContextMenu(picture, picture);
  viewport.append(picture);
  panel.append(close, viewport, caption);
  if (loading) dialog.append(panel, loading);
  else dialog.append(panel);
  document.body.append(dialog);
  const layout = fitMediaPreview(dialog, panel, viewport, null, { fillAvailable: true });
  const disposeDismiss = bindMediaPreviewDismiss(dialog, picture, viewport);
  const loadTimeoutMs = 15_000;
  let disposeZoom = null,
    presenting = false,
    loadingTimer = null,
    loadTimeoutTimer = null;
  const clearLoadTimers = () => {
    clearTimeout(loadingTimer);
    loadingTimer = null;
    clearTimeout(loadTimeoutTimer);
    loadTimeoutTimer = null;
  };
  const finishLoading = () => {
    clearLoadTimers();
    if (!useLoadingState) return;
    dialog.classList.remove("media-preview-loading");
    dialog.classList.add("image-preview-presented");
    dialog.removeAttribute("aria-busy");
    const focusedDialog = document.activeElement?.closest("dialog");
    if (!focusedDialog || focusedDialog === dialog) close.focus({ preventScroll: true });
    loading?.remove();
  };
  const showUnavailable = ({ message = "图片不可用，请关闭后重试", captionPrefix = "图片不可用" } = {}) => {
    if (presenting || !dialog.open) return;
    presenting = true;
    clearLoadTimers();
    disposeZoom?.();
    disposeZoom = null;
    // 中断迟到的事件回调并卸除仍在挂起的地址，防止超时提示后再被延迟到达的 onload/onerror 覆盖。
    picture.onload = null;
    picture.onerror = null;
    try {
      picture.removeAttribute?.("src");
    } catch {}
    viewport.textContent = message;
    viewport.classList.add("image-preview-unavailable");
    caption.textContent = `${captionPrefix}：${image?.alt || "附件"}`;
    finishLoading();
  };
  const present = async ({ fromLoad = false } = {}) => {
    if (presenting || !dialog.open || !picture.complete) return;
    if (!picture.naturalWidth || !picture.naturalHeight) {
      // 无自然尺寸的图片（如无显式宽高且无 viewBox 的 SVG）加载后进入不可预览错误态，避免弹窗永久空白或卡在加载中。
      if (fromLoad) showUnavailable();
      return;
    }
    presenting = true;
    clearLoadTimers();
    try {
      await picture.decode();
    } catch {}
    if (!dialog.open) return;
    if (!picture.naturalWidth || !picture.naturalHeight) {
      presenting = false;
      showUnavailable();
      return;
    }
    layout.resize();
    if (!disposeZoom) {
      // 图片缩放手势仅在打开预览弹窗时按需加载，避免首屏预加载非关键交互模块。
      try {
        const zoomMod = await import("./ui/image-zoom.js");
        if (!dialog.open) return;
        disposeZoom = zoomMod.enableImagePreviewZoom(viewport, picture, mediaPreviewContainsPoint);
      } catch {
        if (!dialog.open) return;
      }
      picture.classList.add("image-preview-ready");
    }
    finishLoading();
  };
  picture.onload = () => void present({ fromLoad: true });
  picture.onerror = () => showUnavailable();
  dialog.oncancel = event => {
    event.preventDefault();
    dialog.close();
  };
  dialog.onclose = () => {
    if (activePopup && (activePopup.trigger === picture || dialog.contains(activePopup.node))) closePopup();
    clearLoadTimers();
    disposeDismiss();
    layout.dispose();
    disposeZoom?.();
    dialog.remove();
    const hasOpenDialog = !!document.querySelector("dialog[open]");
    onClose?.(hasOpenDialog);
    if (trigger?.isConnected && (!document.activeElement || document.activeElement === document.body) && !hasOpenDialog) trigger.focus({ preventScroll: true });
  };
  picture.src = src;
  onOpen?.();
  dialog.showModal();
  layout.resize();
  if (useLoadingState) {
    // 缓存命中时跳过短暂的 loading；慢速加载仅展示状态文案（点击空白遮罩或按 Esc 可随时关闭）。
    loadingTimer = setTimeout(() => {
      loadingTimer = null;
      if (!dialog.open || !dialog.classList.contains("media-preview-loading")) return;
      loading.hidden = false;
    }, loadingDelayMs);
  } else {
    close.focus({ preventScroll: true });
  }
  // 与视频加载 15 秒超时保持一致，超时仍未读取到图片时自动切入超时描述并展示关闭按钮。
  loadTimeoutTimer = setTimeout(() => {
    loadTimeoutTimer = null;
    if (!dialog.open || presenting) return;
    showUnavailable({
      message: "图片加载超时，请检查网络或关闭后重试",
      captionPrefix: "图片加载超时",
    });
  }, loadTimeoutMs);
  void present();
  return {
    close: () => {
      if (dialog.open) dialog.close();
    },
  };
}

async function copyPreviewText(text) {
  let message = "已复制",
    failed = false;
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const field = document.createElement("textarea");
      field.value = text;
      field.readOnly = true;
      field.style.position = "fixed";
      field.style.opacity = "0";
      document.body.append(field);
      try {
        field.select();
        if (!document.execCommand("copy")) throw new Error("copy failed");
      } finally {
        field.remove();
      }
    }
  } catch {
    message = "无法复制，请手动选择内容。";
    failed = true;
  }
  const notice = document.querySelector("#notice");
  if (notice) {
    notice.textContent = message;
    notice.className = `file-preview-notice visible${failed ? " error" : ""}`;
    clearTimeout(copyPreviewText.timer);
    copyPreviewText.timer = setTimeout(() => {
      notice.className = "file-preview-notice";
    }, 6500);
  }
}

function startPreviewPage() {
  let renderer = null,
    request = null,
    generation = 0;
  const host = document.querySelector("#file-preview");
  const params = new URLSearchParams(location.hash.slice(1)),
    raw = Object.fromEntries(params);
  if (raw.line != null) raw.line = /^\d+$/.test(raw.line) ? Number(raw.line) : NaN;
  const target = normalizeWorkspacePreview(raw);
  const showError = (message, retryable = true) => {
    renderer?.dispose();
    renderer = null;
    clearRemoteChannels();
    const status = document.createElement("p");
    status.className = "session-tools-status error-text";
    status.setAttribute("role", "status");
    status.textContent = message;
    if (!retryable) {
      host.replaceChildren(status);
      return;
    }
    const retry = createButton({ label: "重试", variant: "secondary", onClick: () => void load() });
    host.replaceChildren(status, retry);
  };
  async function load() {
    const version = ++generation;
    request?.abort();
    renderer?.dispose();
    renderer = null;
    clearRemoteChannels();
    // 旧缓存打开此页时也不允许远程独立读取；本机页面还须由会话接口确认本机授权。
    if (!desktopWindowBridge("openPreview")) {
      showError("独立预览仅可在 Elves 本机客户端使用。", false);
      return;
    }
    host.textContent = "正在读取文件预览…";
    request = new AbortController();
    const controller = request,
      timeout = setTimeout(() => controller.abort(), 15000);
    try {
      if (!target) throw new Error("文件预览参数无效，请从文件或变更列表重新打开。");
      const session = await requestRemote("/api/session", { credentials: "same-origin", signal: controller.signal }, async response => {
        const data = await response.json();
        if (!response.ok) throw new Error(response.status === 401 ? "访问授权已失效，请在原会话窗口重新登录后重试。" : data.message || "无法连接远程服务。");
        return data;
      });
      if (version !== generation || controller.signal.aborted) return;
      if (session.transport !== "desktop") {
        showError("独立预览仅可在 Elves 本机客户端使用。", false);
        return;
      }
      if (typeof session.device?.id !== "string") throw new Error("远程授权响应无效。");
      activateRemoteChannels(session.device.id);
      host.replaceChildren();
      const context = {
        deviceId: session.device.id,
        workspaceFilePreview: session.capabilities?.workspaceFilePreview === true,
        workspaceHtmlPreview: session.capabilities?.workspaceHtmlPreview === true,
        workspaceChangesLive: session.capabilities?.workspaceChangesLive === true,
        cacheScope: JSON.stringify([session.device.id, session.device.createdAtMs ?? null]),
        readOnly: !!session.readOnly,
        ...(target.threadId ? { threadId: target.threadId } : { creating: true, projectId: target.projectId }),
      };
      // 此页仅执行现有文件读取接口，不启动会话、轮询聊天、恢复输入回执或复制主窗口草稿；
      // 按需动态导入 session-tools.js，避免主工作区引用 openWorkspacePreviewWindow 时把工具面板静态拉进首屏（ARCH-R10）。
      const { mountWorkspacePreview } = await import("./session-tools.js");
      if (version !== generation || controller.signal.aborted) return;
      renderer = mountWorkspacePreview(
        {
          workspace: host,
          getContext: () => context,
          openImagePreview: (link, image) => {
            const raw = link?.getAttribute?.("href") || image?.originalImageSource || image?.getAttribute?.("src") || image?.src || "";
            const workspaceSource = /^\/api\/workspace\/media\/[a-f0-9]{64}$/u.test(raw);
            const source = workspaceSource ? raw : safeInlineImageSource(raw, { allowSvg: true });
            if (!source) return;
            return openImagePreviewDialog({ trigger: link, image, src: source, originalSource: source });
          },
          openVideoPreview: (trigger, source, poster, name, fileAccess = null) => openVideoPreview(trigger, source, poster, name, () => {}, fileAccess),
          onUnauthorized: () => showError("访问授权已失效，请在原会话窗口重新登录后重试。"),
          copyText: copyPreviewText,
        },
        target,
      );
      document.title = `${target.path.split(/[\\/]/).at(-1)}${target.kind === "change" ? " · 变更" : ""} · Elves`;
    } catch (error) {
      if (version === generation) showError(controller.signal.aborted ? "读取超时，请检查网络后重试。" : error.message);
    } finally {
      clearTimeout(timeout);
    }
  }
  // 独立文件预览窗口未挂载主页面 global-input.js 与 page-lifecycle.js，补充隐藏态动画暂停同步、输入模态仲裁、统一文本右键菜单及点击外部、Esc 收起弹层。
  const syncPageHiddenAttribute = (forceHidden = null) => {
    const dataset = document?.documentElement?.dataset;
    if (dataset) dataset.pageHidden = (forceHidden === null ? document.hidden : forceHidden) ? "true" : "false";
  };
  syncPageHiddenAttribute();
  document.addEventListener("visibilitychange", () => syncPageHiddenAttribute());
  window.addEventListener("pagehide", () => syncPageHiddenAttribute(true));
  window.addEventListener("pageshow", () => syncPageHiddenAttribute());
  markPointerModality(document);
  // 输入模态仲裁与 F5/Ctrl+F5 拦截复用 ui/text-context-menu.js 单一实现（与 global-input.js 及 desktop.rs 保持一致）。
  installInputModalityAndF5Guards({ win: window, doc: document, listenDocumentPointerdown: false });
  installTextContextMenu();
  document.addEventListener("pointerdown", event => {
    markPointerModality(document);
    if (activePopup && !activePopup.node.contains(event.target) && !activePopup.trigger.contains(event.target)) closePopup();
  });
  // 捕获阶段优先拦截 Escape 收起右键/下拉弹层并阻断同层后续监听，避免输入框右键菜单按 Esc 先清空搜索词或销毁编辑态；
  // 展开二级子菜单且事件落在当前弹层内时放行给 ui/popup.js 仅关闭子菜单，与 global-input.js 保持一致。
  document.addEventListener(
    "keydown",
    event => {
      if (blockF5Shortcut(event)) return;
      if (event.isComposing) return;
      if (isKeyboardNavigationKey(event)) document.documentElement.dataset.inputModality = "keyboard";
      if (event.key === "Escape" && activePopup) {
        if (activePopup.submenu && activePopup.node?.contains?.(event.target)) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closePopup(true);
      }
    },
    true,
  );
  window.addEventListener("pagehide", () => {
    closePopup();
    ++generation;
    request?.abort();
    renderer?.dispose();
    renderer = null;
    clearRemoteChannels();
  });
  window.addEventListener("pageshow", event => {
    if (event.persisted) void load();
  });
  window.addEventListener("storage", event => {
    if (event.key === appearanceKey) applyAppearance();
  });
  applyAppearance();
  void load();
}

if (typeof location !== "undefined" && location.pathname === "/file-preview.html") startPreviewPage();
