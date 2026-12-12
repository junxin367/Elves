// 消息媒体的底层部分：图片读取记录与归属、图片预览，以及 Mermaid 渲染调度与 Markdown 渲染版本。

import {
  bindMediaPreviewDismiss, closeActiveMediaPreviews, fitMediaPreview, mediaPreviewContainsPoint,
  safeInlineImageSource, setVideoPreviewObserver
} from "../../attachments.js";
import { remoteMediaUrl } from "../../channels.js";
import { desktopImagePattern } from "../../local-inputs.js";
import { renderMermaidBlocks, withStableMessageLayout } from "../../markdown.js";
import { $, button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { bindImageContextMenu } from "../../ui/media-menu.js";
import { activePopup, closePopup } from "../../ui/popup.js";
import { enableImagePreviewZoom } from "../../ui/image-zoom.js";
import { getPageLeaving, session } from "../../core/state.js";
import {
  conversationPaneFromNode, getMainConversationPane, getSideConversationPanes, readMainSessionState
} from "../../core/pane-registry.js";
import { privateInputScope } from "../session/capabilities.js";
import { rememberTransientHistory } from "../session/related.js";
import { composerScroll, messagesWidthAnchor } from "../shell-state.js";

export const messageImageMediaReads = new WeakMap(), messageImageRefreshes = new Map();
export function abortMessageImageRefreshes({ pane = null, mainOnly = false } = {}) {
  const mainPane = mainOnly && typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  for (const [key, request] of [...messageImageRefreshes.entries()]) {
    const matches = pane
      ? request.pane === pane
      : mainOnly
        ? (!request.pane || request.pane === mainPane)
        : true;
    if (!matches) continue;
    request.controller?.abort?.();
    messageImageRefreshes.delete(key);
  }
}
export let messageImageReadSequence = 0;
if (typeof setVideoPreviewObserver === "function") {
  setVideoPreviewObserver((trigger, dialog) => {
    if (typeof conversationPaneFromNode === "function") {
      conversationPaneFromNode(trigger)?.noteOpenedMediaPreview?.(dialog);
    }
  });
}
export function setMessageImageReadSequence(value) { return messageImageReadSequence = value; }
export let markdownRenderVersion = 0;
export function setMarkdownRenderVersion(value) { return markdownRenderVersion = value; }
let mermaidScanPending = false;
export function openImagePreview(link, image) {
  const source = link?.getAttribute?.("href") || image?.originalImageSource || image?.getAttribute?.("src") || "";
  const remoteSource = /^\/api\/images\/[A-Za-z0-9_-]{20,128}$/.test(source);
  const desktopSource = source.startsWith("/api/desktop/input-files/") && desktopImagePattern.test(source);
  const unifiedStagedSource = source.startsWith("/api/input-files/") && desktopImagePattern.test(source);
  // 工作区文件图片使用同源受权 /api/workspace/media/<64hex>，不经远程媒体第二线路，直接复用本组件整页预览。
  const workspaceSource = /^\/api\/workspace\/media\/[a-f0-9]{64}$/u.test(source);
  const inlineSource = safeInlineImageSource(source, { allowSvg: true });
  if (!remoteSource && !desktopSource && !unifiedStagedSource && !workspaceSource && !inlineSource) return;
  const isDiagram = image?.isDiagram === true || image?.classList?.contains?.("mermaid-diagram") === true;
  // 用户要求图片、视频与流程图查看共用同一个顶层媒体预览容器（PC 同文档侧边标签直接复用），
  // 打开新预览前按 [open] 互斥关闭全部在途媒体弹窗并收起旧弹层。
  if (activePopup) closePopup();
  closeActiveMediaPreviews();
  rememberTransientHistory();
  const trigger = link;
  const dialog = element("dialog", "image-preview-dialog media-preview-loading");
  if (typeof conversationPaneFromNode === "function") {
    conversationPaneFromNode(link || image)?.noteOpenedMediaPreview?.(dialog);
  }
  dialog.id = "image-preview-dialog";
  dialog.setAttribute("aria-label", image?.alt || "图片预览");
  dialog.setAttribute("aria-busy", "true");
  const panel = element("figure", "image-preview-panel");
  const close = button("", "关闭图片预览", () => dialog.close(), "image-preview-close");
  close.append(icon("close"));
  const loading = element("div", "media-preview-loading-indicator");
  loading.hidden = true;
  const loadingStatus = element("span", "media-preview-loading-label", "正在加载图片…");
  loadingStatus.setAttribute("role", "status");
  const loadingSpinner = element("span", "spinner");
  loadingSpinner.setAttribute("aria-hidden", "true");
  if (typeof icon === "function") loadingSpinner.append(icon("sessionActive"));
  loadingStatus.prepend(loadingSpinner);
  // 用户要求图片预览加载态不再渲染「取消」按钮（已有点击遮罩/Esc 关闭弹窗能力）；
  // 若长时间读取不到图片，由下方 15 秒超时计时器切入超时说明，避免无限转圈。
  loading.append(loadingStatus);
  const preview = element("img", isDiagram ? "image-preview-image image-preview-diagram" : "image-preview-image");
  if (isDiagram) {
    // 固化打开时刻的主题背景底色，避免弹窗打开期间系统自动切主题导致已渲染静态 SVG 前景与背景失配。
    const surfaceBg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
    if (surfaceBg) preview.style.backgroundColor = surfaceBg;
  }
  const viewport = element("div", "image-preview-viewport");
  viewport.tabIndex = 0;
  viewport.setAttribute("role", "group");
  // 放大预览视口不设原生 title，避免鼠标停留看图时弹出系统提示遮挡画面，缩放说明由 aria-label 保留。
  viewport.setAttribute("aria-label", "图片预览，可双指或滚轮缩放、拖动查看，按 0 恢复完整显示");
  const caption = element("figcaption", "image-preview-caption", image?.alt || "图片");
  const layout = fitMediaPreview(dialog, panel, viewport, null, { fillAvailable: true });
  const loadTimeoutMs = 15_000;
  let disposeZoom = null, presenting = false, loadingTimer = null, loadTimeoutTimer = null;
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
  const clearLoadTimers = () => {
    clearTimeout(loadingTimer);
    loadingTimer = null;
    clearTimeout(loadTimeoutTimer);
    loadTimeoutTimer = null;
  };
  const finishLoading = () => {
    clearLoadTimers();
    dialog.classList.remove("media-preview-loading");
    dialog.classList.add("image-preview-presented");
    dialog.removeAttribute("aria-busy");
    focusControl(close);
    loading.remove();
  };
  const showUnavailable = ({
    message = "图片不可用，请关闭后重试",
    captionPrefix = "图片不可用",
  } = {}) => {
    if (presenting || !dialog.open) return;
    presenting = true;
    clearLoadTimers();
    disposeZoom?.(); disposeZoom = null;
    // 中断迟到的事件回调并卸除仍在挂起的地址，防止超时提示后再被延迟到达的 onload/onerror 覆盖。
    preview.onload = null;
    preview.onerror = null;
    try { preview.removeAttribute?.("src"); } catch {}
    viewport.textContent = message;
    viewport.classList.add("image-preview-unavailable");
    caption.textContent = `${captionPrefix}：${image?.alt || "附件"}`;
    finishLoading();
  };
  const present = async ({ fromLoad = false } = {}) => {
    if (presenting || !dialog.open || !preview.complete) return;
    if (!preview.naturalWidth || !preview.naturalHeight) {
      // 无自然尺寸的图片（如无显式宽高且无 viewBox 的 SVG）加载后进入不可预览错误态，避免弹窗永久卡在加载中。
      if (fromLoad) showUnavailable();
      return;
    }
    presenting = true;
    clearLoadTimers();
    try { await preview.decode(); } catch {}
    if (!dialog.open) return;
    if (!preview.naturalWidth || !preview.naturalHeight) {
      presenting = false;
      showUnavailable();
      return;
    }
    layout.resize();
    initializeZoom();
    finishLoading();
  };
  preview.onload = () => void present({ fromLoad: true });
  if (remoteSource || unifiedStagedSource) preview.crossOrigin = "anonymous";
  preview.originalImageSource = source;
  preview.alt = image?.alt || "图片预览"; preview.src = desktopSource || workspaceSource ? source : remoteMediaUrl(remoteSource || unifiedStagedSource ? source : inlineSource);
  // 模态 dialog 会把外部节点置为 inert，右键弹层不能挂到 document.body；留空 host 由 popup.js 挂入当前 dialog 并走 popover top-layer，兼顾可点击与不被裁剪。
  bindImageContextMenu(preview, preview);
  preview.onerror = () => showUnavailable();
  viewport.append(preview);
  panel.append(close, viewport, caption); dialog.append(panel, loading); document.body.append(dialog);
  const disposeDismiss = bindMediaPreviewDismiss(dialog, preview, viewport);
  dialog.oncancel = event => { event.preventDefault(); dialog.close(); };
  dialog.onclose = () => {
    if (activePopup && (activePopup.trigger === preview || dialog.contains(activePopup.node))) closePopup();
    clearLoadTimers();
    disposeDismiss();
    layout.dispose();
    disposeZoom?.();
    dialog.remove();
    const hasOpenDialog = !!document.querySelector("dialog[open]");
    document.body.classList.toggle("modal-open", hasOpenDialog);
    if (trigger?.isConnected && (!document.activeElement || document.activeElement === document.body) && !hasOpenDialog)
      trigger.focus({ preventScroll: true });
  };
  document.body.classList.add("modal-open");
  dialog.showModal();
  layout.resize();
  // 缓存命中时跳过短暂的 loading；慢速加载仅展示状态文案（点击空白遮罩或按 Esc 可随时关闭）。
  loadingTimer = setTimeout(() => {
    loadingTimer = null;
    if (!dialog.open || !dialog.classList.contains("media-preview-loading")) return;
    loading.hidden = false;
  }, 150);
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
  return { close: () => { if (dialog.open) dialog.close(); } };
}
export function messageImageOwner(node, url) {
  const message = node.closest("[data-key]"), turnId = message?.closest(".turn[data-turn-id]")?.dataset.turnId;
  const pane = typeof conversationPaneFromNode === "function" ? conversationPaneFromNode(node) : null;
  if (pane) {
    const rendered = pane.state.renderedItems.get(message?.dataset.key);
    const item = pane.state.turns.get(turnId)?.items?.find(entry => entry.id === rendered?.item?.id
      && message.dataset.key === `${turnId}:${entry.id}`);
    const asset = item?.remoteImages?.find(entry => entry.url === url && typeof entry.source === "string");
    if (!pane.threadId || !turnId || !item || !asset) return null;
    return {
      threadId: pane.threadId, turnId, itemId: item.id, source: asset.source,
      scope: privateInputScope(session), selection: pane.bindingEpoch, pane
    };
  }
  const rendered = readMainSessionState().renderedItems.get(message?.dataset.key);
  const item = readMainSessionState().turns.get(turnId)?.items?.find(item => item.id === rendered?.item?.id
    && message.dataset.key === `${turnId}:${item.id}`);
  const asset = item?.remoteImages?.find(asset => asset.url === url && typeof asset.source === "string");
  if (!readMainSessionState().selectedId || !turnId || !item || !asset) return null;
  return { threadId: readMainSessionState().selectedId, turnId, itemId: item.id, source: asset.source,
    scope: privateInputScope(session), selection: readMainSessionState().selectionVersion };
}
export function currentMessageImageOwner(owner) {
  if (owner?.pane) {
    return !owner.pane.disposed && owner.pane.visible && owner.threadId === owner.pane.threadId
      && (owner.selection == null || owner.selection === owner.pane.bindingEpoch)
      && owner.scope === privateInputScope(session) && !getPageLeaving();
  }
  return owner && owner.threadId === readMainSessionState().selectedId && owner.selection === readMainSessionState().selectionVersion
    && owner.scope === privateInputScope(session) && !getPageLeaving();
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
    const root = $("#messages"), version = readMainSessionState().selectionVersion;
    if (root?.isConnected) {
      renderMermaidBlocks(root, () => {
        if (version === readMainSessionState().selectionVersion && root === $("#messages") && root.isConnected && root.clientHeight > 0) {
          const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
          mainPane?.setHistoryScrollTop?.(root.scrollTop);
          mainPane?.updateScrollControl?.();
        }
      }, (change, layoutOptions) => {
        if (version !== readMainSessionState().selectionVersion || root !== $("#messages") || !root.isConnected) return;
        if (root.clientHeight > 0) {
          withStableMessageLayout(root, change, {
            follow: readMainSessionState().followMessages && !composerScroll?.collapsed,
            allowShrinkAbsorb: layoutOptions?.allowShrinkAbsorb !== false,
            // Mermaid 异步渲染改写 #messages.scrollTop 或收缩缓冲时通知 widthAnchor 刷新抑制窗口，避免拖拽调宽期间误解除锚点锁定。
            onScrollChange: (node, beforeTop, meta) => messagesWidthAnchor?.noteProgrammaticScroll?.(node, beforeTop, meta)
          });
        } else {
          // 主工作区暂时隐藏（如切到设置页）时仍需落定 DOM 替换，防止 mermaidKey 已占位却永久停留在“正在生成图表…”。
          change();
        }
      }, openImagePreview);
    }
    if (typeof getSideConversationPanes === "function") {
      for (const pane of getSideConversationPanes()) {
        const paneRoot = pane.refs?.messages;
        if (pane.disposed || !pane.visible || !paneRoot?.isConnected) continue;
        renderMermaidBlocks(paneRoot, () => {
          if (!pane.disposed && pane.visible && paneRoot.isConnected && paneRoot.clientHeight > 0) {
            pane.setHistoryScrollTop?.(paneRoot.scrollTop);
            pane.updateScrollControl?.();
          }
        }, (change, layoutOptions) => {
          if (pane.disposed || !paneRoot.isConnected) return;
          if (pane.visible && paneRoot.clientHeight > 0) {
            withStableMessageLayout(paneRoot, change, {
              follow: pane.state.followMessages && !(pane.composerScroll?.collapsed),
              allowShrinkAbsorb: layoutOptions?.allowShrinkAbsorb !== false,
              onScrollChange: (node, beforeTop, meta) => pane.widthAnchor?.noteProgrammaticScroll?.(node, beforeTop, meta)
            });
          } else {
            // 侧边标签在解码期间切到隐藏态时仍必须执行 DOM 替换，避免切回后因 mermaidKey 命中而永久卡在“正在生成图表…”。
            change();
          }
        }, openImagePreview);
      }
    }
  });
}
