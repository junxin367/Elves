// 消息媒体的底层部分：图片读取记录与归属、图片预览，以及 Mermaid 渲染调度与 Markdown 渲染版本。

import { safeInlineImageSource, setVideoPreviewObserver } from "../../attachments.js";
import { remoteMediaUrl } from "../../channels.js";
import { desktopImagePattern } from "../../local-inputs.js";
import { renderMermaidBlocks, withStableMessageLayout } from "../../markdown.js";
import { $ } from "../../ui/dom.js";
import { openImagePreviewDialog } from "../../workspace-preview.js";
import { getPageLeaving, session } from "../../core/state.js";
import { conversationPaneFromNode, getMainConversationPane, getSideConversationPanes, readMainSessionState } from "../../core/pane-registry.js";
import { privateInputScope } from "../session/capabilities.js";
import { rememberTransientHistory } from "../session/related.js";
import { composerScroll, messagesWidthAnchor } from "../shell-state.js";

export const messageImageMediaReads = new WeakMap(),
  messageImageRefreshes = new Map();
export function abortMessageImageRefreshes({ pane = null, mainOnly = false } = {}) {
  const mainPane = mainOnly ? getMainConversationPane() : null;
  for (const [key, request] of [...messageImageRefreshes.entries()]) {
    const matches = pane ? request.pane === pane : mainOnly ? !request.pane || request.pane === mainPane : true;
    if (!matches) continue;
    request.controller?.abort?.();
    messageImageRefreshes.delete(key);
  }
}
export let messageImageReadSequence = 0;
setVideoPreviewObserver((trigger, dialog) => {
  conversationPaneFromNode(trigger)?.noteOpenedMediaPreview?.(dialog);
});
export function setMessageImageReadSequence(value) {
  return (messageImageReadSequence = value);
}
export let markdownRenderVersion = 0;
export function setMarkdownRenderVersion(value) {
  return (markdownRenderVersion = value);
}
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
  const resolvedSrc = desktopSource || workspaceSource ? source : remoteMediaUrl(remoteSource || unifiedStagedSource ? source : inlineSource);
  return openImagePreviewDialog({
    trigger: link,
    image,
    src: resolvedSrc,
    originalSource: source,
    crossOrigin: remoteSource || unifiedStagedSource ? "anonymous" : "",
    loadingDelayMs: 150,
    onBeforeOpen: rememberTransientHistory,
    onDialogCreated: dialog => {
      conversationPaneFromNode(link || image)?.noteOpenedMediaPreview?.(dialog);
    },
    onOpen: () => document.body.classList.add("modal-open"),
    onClose: hasOpenDialog => document.body.classList.toggle("modal-open", hasOpenDialog),
  });
}
export function matchesRenderedMessageItem(entry, renderedItemId, turnId, messageKey) {
  return entry?.id === renderedItemId && messageKey === `${turnId}:${entry?.id}`;
}

export function messageImageOwner(node, url) {
  const message = node.closest("[data-key]"),
    turnId = message?.closest(".turn[data-turn-id]")?.dataset.turnId;
  const pane = conversationPaneFromNode(node);
  if (pane) {
    const rendered = pane.state.renderedItems.get(message?.dataset.key);
    const item = pane.state.turns.get(turnId)?.items?.find(entry => matchesRenderedMessageItem(entry, rendered?.item?.id, turnId, message.dataset.key));
    const asset = item?.remoteImages?.find(entry => entry.url === url && typeof entry.source === "string");
    if (!pane.threadId || !turnId || !item || !asset) return null;
    return {
      threadId: pane.threadId,
      turnId,
      itemId: item.id,
      source: asset.source,
      scope: privateInputScope(session),
      selection: pane.bindingEpoch,
      pane,
    };
  }
  const rendered = readMainSessionState().renderedItems.get(message?.dataset.key);
  const item = readMainSessionState()
    .turns.get(turnId)
    ?.items?.find(entry => matchesRenderedMessageItem(entry, rendered?.item?.id, turnId, message.dataset.key));
  const asset = item?.remoteImages?.find(asset => asset.url === url && typeof asset.source === "string");
  if (!readMainSessionState().selectedId || !turnId || !item || !asset) return null;
  return {
    threadId: readMainSessionState().selectedId,
    turnId,
    itemId: item.id,
    source: asset.source,
    scope: privateInputScope(session),
    selection: readMainSessionState().selectionVersion,
  };
}
export function currentMessageImageOwner(owner) {
  if (owner?.pane) {
    return (
      !owner.pane.disposed &&
      owner.pane.visible &&
      owner.threadId === owner.pane.threadId &&
      (owner.selection == null || owner.selection === owner.pane.bindingEpoch) &&
      owner.scope === privateInputScope(session) &&
      !getPageLeaving()
    );
  }
  return (
    owner &&
    owner.threadId === readMainSessionState().selectedId &&
    owner.selection === readMainSessionState().selectionVersion &&
    owner.scope === privateInputScope(session) &&
    !getPageLeaving()
  );
}
function latestMediaReadVersion(reads) {
  if (!(reads instanceof Map)) return 0;
  let latest = 0;
  for (const entry of reads.values()) if (Number.isSafeInteger(entry?.version) && entry.version > latest) latest = entry.version;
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
    const root = $("#messages"),
      version = readMainSessionState().selectionVersion;
    if (root?.isConnected) {
      renderMermaidBlocks(
        root,
        () => {
          if (version === readMainSessionState().selectionVersion && root === $("#messages") && root.isConnected && root.clientHeight > 0) {
            const mainPane = getMainConversationPane();
            mainPane?.setHistoryScrollTop?.(root.scrollTop);
            mainPane?.updateScrollControl?.();
          }
        },
        (change, layoutOptions) => {
          if (version !== readMainSessionState().selectionVersion || root !== $("#messages") || !root.isConnected) return;
          if (root.clientHeight > 0) {
            withStableMessageLayout(root, change, {
              follow: readMainSessionState().followMessages && !composerScroll?.collapsed,
              allowShrinkAbsorb: layoutOptions?.allowShrinkAbsorb !== false,
              // Mermaid 异步渲染改写 #messages.scrollTop 或收缩缓冲时通知 widthAnchor 刷新抑制窗口，避免拖拽调宽期间误解除锚点锁定。
              onScrollChange: (node, beforeTop, meta) => messagesWidthAnchor?.noteProgrammaticScroll?.(node, beforeTop, meta),
            });
          } else {
            // 主工作区暂时隐藏（如切到设置页）时仍需落定 DOM 替换，防止 mermaidKey 已占位却永久停留在“正在生成图表…”。
            change();
          }
        },
        openImagePreview,
      );
    }
    for (const pane of getSideConversationPanes()) {
      const paneRoot = pane.refs?.messages;
      if (pane.disposed || !pane.visible || !paneRoot?.isConnected) continue;
      renderMermaidBlocks(
        paneRoot,
        () => {
          if (!pane.disposed && pane.visible && paneRoot.isConnected && paneRoot.clientHeight > 0) {
            pane.setHistoryScrollTop?.(paneRoot.scrollTop);
            pane.updateScrollControl?.();
          }
        },
        (change, layoutOptions) => {
          if (pane.disposed || !paneRoot.isConnected) return;
          if (pane.visible && paneRoot.clientHeight > 0) {
            withStableMessageLayout(paneRoot, change, {
              follow: pane.state.followMessages && !pane.composerScroll?.collapsed,
              allowShrinkAbsorb: layoutOptions?.allowShrinkAbsorb !== false,
              onScrollChange: (node, beforeTop, meta) => pane.widthAnchor?.noteProgrammaticScroll?.(node, beforeTop, meta),
            });
          } else {
            // 侧边标签在解码期间切到隐藏态时仍必须执行 DOM 替换，避免切回后因 mermaidKey 命中而永久卡在“正在生成图表…”。
            change();
          }
        },
        openImagePreview,
      );
    }
  });
}
