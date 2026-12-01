// 消息媒体的底层部分：图片读取记录与归属、图片预览，以及 Mermaid 渲染调度与 Markdown 渲染版本。

import {
  bindMediaPreviewDismiss, fitMediaPreview, mediaPreviewContainsPoint, requestWorkspaceMediaPreview,
  safeInlineImageSource
} from "../../attachments.js";
import { remoteMediaUrl } from "../../channels.js";
import { desktopImagePattern } from "../../local-inputs.js";
import { renderMermaidBlocks, withStableMessageLayout } from "../../markdown.js";
import { createButton } from "../../ui/button.js";
import { $, button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { bindImageContextMenu } from "../../ui/media-menu.js";
import { enableImagePreviewZoom } from "../../ui/image-zoom.js";
import { pageLeaving, selectedId, selectionVersion, session, turns } from "../../core/state.js";
import { followMessages, renderedItems } from "../conversation/history-state.js";
import { privateInputScope } from "../session/capabilities.js";
import { rememberTransientHistory } from "../session/related.js";
import { composerScroll } from "../shell-state.js";

export const messageImageMediaReads = new WeakMap(), messageImageRefreshes = new Map();
export let messageImageReadSequence = 0;
export function setMessageImageReadSequence(value) { return messageImageReadSequence = value; }
export let markdownRenderVersion = 0;
export function setMarkdownRenderVersion(value) { return markdownRenderVersion = value; }
let mermaidScanPending = false;
export function openImagePreview(link, image) {
  const source = link.getAttribute("href") || image.originalImageSource || image.getAttribute("src") || "";
  const remoteSource = /^\/api\/images\/[A-Za-z0-9_-]{20,128}$/.test(source);
  const desktopSource = source.startsWith("/api/desktop/input-files/") && desktopImagePattern.test(source);
  const inlineSource = safeInlineImageSource(source, { allowSvg: true });
  if (!remoteSource && !desktopSource && !inlineSource) return;
  // 用户要求 PC 侧边图片与主会话一样覆盖 Elves 可视区域，本机暂存原图也必须转交主页面。
  // 只传已校验的原图地址；主页面继续核对来源 iframe，图片读取保留本机设备授权校验。
  if (requestWorkspaceMediaPreview({ kind: "image", source: remoteSource || desktopSource ? source : inlineSource, name: image.alt || "图片" })) return;
  $("#image-preview-dialog")?.close();
  rememberTransientHistory();
  const trigger = link;
  const dialog = element("dialog", "image-preview-dialog media-preview-loading");
  dialog.id = "image-preview-dialog";
  dialog.setAttribute("aria-label", image.alt || "图片预览");
  dialog.setAttribute("aria-busy", "true");
  const panel = element("figure", "image-preview-panel");
  const close = button("", "关闭图片预览", () => dialog.close(), "image-preview-close");
  close.append(icon("close"));
  const loading = element("div", "media-preview-loading-indicator");
  loading.hidden = true;
  const loadingStatus = element("span", "media-preview-loading-label", "正在加载图片…");
  loadingStatus.setAttribute("role", "status");
  loadingStatus.prepend(element("span", "spinner"));
  const cancel = createButton({
    label: "取消", accessibleLabel: "取消加载图片", variant: "secondary", size: "sm",
    className: "media-preview-loading-cancel", onClick: () => dialog.close(),
  });
  loading.append(loadingStatus, cancel);
  const preview = element("img", "image-preview-image");
  const viewport = element("div", "image-preview-viewport");
  viewport.tabIndex = 0;
  viewport.setAttribute("role", "group");
  viewport.setAttribute("aria-label", "图片预览，可双指或滚轮缩放、拖动查看，按 0 恢复完整显示");
  viewport.title = "双指或滚轮缩放，拖动查看；双击缩放或恢复完整显示";
  const caption = element("figcaption", "image-preview-caption", image.alt || "图片");
  const layout = fitMediaPreview(dialog, panel, viewport, null, { fillAvailable: true });
  let disposeZoom = null, presenting = false, loadingTimer = null;
  preview.draggable = false;
  preview.decoding = "async";
  const initializeZoom = () => {
    if (!dialog.open || disposeZoom || !preview.complete
        || !preview.naturalWidth || !preview.naturalHeight) return;
    disposeZoom = enableImagePreviewZoom(viewport, preview, mediaPreviewContainsPoint);
    preview.classList.add("image-preview-ready");
  };
  const focusControl = control => {
    const focusedDialog = document.activeElement?.closest("dialog");
    if (!focusedDialog || focusedDialog === dialog) control.focus({ preventScroll: true });
  };
  const finishLoading = () => {
    clearTimeout(loadingTimer);
    loadingTimer = null;
    dialog.classList.remove("media-preview-loading");
    dialog.classList.add("image-preview-presented");
    dialog.removeAttribute("aria-busy");
    focusControl(close);
    loading.remove();
  };
  const present = async () => {
    if (presenting || !dialog.open || !preview.complete || !preview.naturalWidth || !preview.naturalHeight) return;
    presenting = true;
    try { await preview.decode(); } catch {}
    if (!dialog.open) return;
    layout.resize();
    initializeZoom();
    finishLoading();
  };
  preview.onload = present;
  if (remoteSource) preview.crossOrigin = "anonymous";
  preview.originalImageSource = source;
  preview.alt = image.alt || "图片预览"; preview.src = desktopSource ? source : remoteMediaUrl(remoteSource ? source : inlineSource);
  bindImageContextMenu(preview, preview, { host: document.body });
  preview.onerror = () => {
    disposeZoom?.();
    viewport.textContent = "图片不可用，请关闭后重试";
    viewport.classList.add("image-preview-unavailable");
    caption.textContent = `图片不可用：${image.alt || "附件"}`;
    finishLoading();
  };
  viewport.append(preview);
  panel.append(close, viewport, caption); dialog.append(panel, loading); document.body.append(dialog);
  const disposeDismiss = bindMediaPreviewDismiss(dialog, preview, viewport);
  dialog.oncancel = event => { event.preventDefault(); dialog.close(); };
  dialog.onclose = () => {
    clearTimeout(loadingTimer);
    disposeDismiss();
    layout.dispose();
    disposeZoom?.();
    dialog.remove();
    document.body.classList.toggle("modal-open", !!document.querySelector("dialog[open]"));
    if (trigger.isConnected && document.activeElement === document.body) trigger.focus({ preventScroll: true });
  };
  document.body.classList.add("modal-open");
  dialog.showModal();
  layout.resize();
  // 缓存命中时跳过短暂的 loading，慢速加载仍可取消。
  loadingTimer = setTimeout(() => {
    loadingTimer = null;
    if (!dialog.open || !dialog.classList.contains("media-preview-loading")) return;
    loading.hidden = false;
    focusControl(cancel);
  }, 150);
  void present();
  return { close: () => { if (dialog.open) dialog.close(); } };
}
export function messageImageOwner(node, url) {
  const message = node.closest("[data-key]"), turnId = message?.closest(".turn[data-turn-id]")?.dataset.turnId;
  const rendered = renderedItems.get(message?.dataset.key);
  const item = turns.get(turnId)?.items?.find(item => item.id === rendered?.item?.id
    && message.dataset.key === `${turnId}:${item.id}`);
  const asset = item?.remoteImages?.find(asset => asset.url === url && typeof asset.source === "string");
  if (!selectedId || !turnId || !item || !asset) return null;
  return { threadId: selectedId, turnId, itemId: item.id, source: asset.source,
    scope: privateInputScope(session), selection: selectionVersion };
}
export function currentMessageImageOwner(owner) {
  return owner && owner.threadId === selectedId && owner.selection === selectionVersion
    && owner.scope === privateInputScope(session) && !pageLeaving;
}
function latestMediaReadVersion(reads) {
  if (!(reads instanceof Map)) return 0;
  let latest = 0;
  for (const entry of reads.values())
    if (Number.isSafeInteger(entry?.version) && entry.version > latest) latest = entry.version;
  return latest;
}
export function itemMediaReadVersion(item) {
  if (!item || typeof item !== "object") return 0;
  return latestMediaReadVersion(messageImageMediaReads.get(item) || messageImageMediaReads.get(item.remoteImages));
}
export function remoteImagesMediaVersion(remoteImages) {
  return Array.isArray(remoteImages) ? latestMediaReadVersion(messageImageMediaReads.get(remoteImages)) : 0;
}
export function assetMediaReadVersion(asset) {
  const version = asset && typeof asset === "object" ? messageImageMediaReads.get(asset) : 0;
  return Number.isSafeInteger(version) ? version : 0;
}
export function scheduleMermaidBlocks() {
  if (mermaidScanPending) return;
  mermaidScanPending = true;
  queueMicrotask(() => {
    mermaidScanPending = false;
    const root = $("#messages"), version = selectionVersion;
    if (!root?.isConnected) return;
    renderMermaidBlocks(root, () => {
      if (version === selectionVersion && root === $("#messages") && root.isConnected
          && followMessages && !composerScroll?.collapsed) root.scrollTop = root.scrollHeight;
    }, change => {
      if (version === selectionVersion && root === $("#messages") && root.isConnected)
        withStableMessageLayout(root, change, { follow: followMessages && !composerScroll?.collapsed });
    });
  });
}
