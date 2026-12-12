// 消息媒体与 Markdown：消息图片绑定与刷新、Markdown 渲染与刷新、图片视图；图片读取记录、预览缩放与 Mermaid 调度在 media-state.js。

import { bindMessageVideos, loadAttachmentThumbnail, retryOriginalImage, safeInlineImageSource } from "../../attachments.js";
import { prepareRemoteTunnelAccess } from "../../channels.js";
import { desktopImagePattern } from "../../local-inputs.js";
import {
  bindLocalFileReferences,
  isMarkdownRendererReady,
  markdown,
  markdownBlocks,
  prepareMessageImage,
  settleMessageImage,
  settlePendingFileReference,
  stabilizeStreamingMarkdown,
  withStableMessageLayout,
} from "../../markdown.js";
import { copyText } from "../../ui/clipboard.js";
import { $, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { bindImageContextMenu } from "../../ui/media-menu.js";
import { notice } from "../../ui/notice.js";
import { renderMessages } from "../../core/actions.js";
import {
  conversationPaneFromNode,
  getMainConversationPane,
  notifySidePanesMarkdownRefresh,
  readMainSessionState,
} from "../../core/pane-registry.js";
import { api } from "../api.js";
import { normalizeSkillFilePath } from "../composer/composer-rules.js";
import { computeFileMentionDisplayMap } from "../composer/file-mentions.js";
import { skillToken } from "../composer/prompt-editor.js";
import { skillRenderVersion } from "../composer/skill-catalog.js";
import { updateScrollControl } from "../conversation/history-state.js";
import { scheduleHistoryLoad } from "../conversation/history.js";
import { prefersReducedMotion } from "../conversation/stream-pacer.js";
import { mergeRemoteImageProjection } from "../conversation/transcript-events.js";
import { rememberTranscript } from "../conversation/transcript.js";
import { localFileReferenceActions } from "../local-files.js";
import { quoteIconName, quotePreviewText } from "../quotes/model.js";
import { locateQuoteTarget } from "../quotes/render.js";
import { reconcileChildren } from "./item-presentation.js";
import {
  assetMediaReadVersion,
  currentMessageImageOwner,
  itemMediaReadVersion,
  markdownRenderVersion,
  messageImageOwner,
  messageImageReadSequence,
  messageImageRefreshes,
  openImagePreview,
  remoteImagesMediaVersion,
  scheduleMermaidBlocks,
  setMarkdownRenderVersion,
  setMessageImageReadSequence,
} from "./media-state.js";
import { composerScroll, messagesWidthAnchor, sessionTools } from "../shell-state.js";

async function refreshMessageImageAsset(owner) {
  if (!currentMessageImageOwner(owner)) return null;
  const targetTurns = owner.pane ? owner.pane.state.turns : readMainSessionState().turns;
  const key = JSON.stringify([owner.scope, owner.pane ? owner.pane.id : "main", owner.selection ?? null, owner.threadId, owner.turnId]);
  let request = messageImageRefreshes.get(key);
  if (!request) {
    request = {
      controller: new AbortController(),
      pane: owner.pane || null,
      targets: new Map(),
      promise: null,
      mediaReadVersion: setMessageImageReadSequence(messageImageReadSequence + 1),
    };
    messageImageRefreshes.set(key, request);
    request.promise = Promise.resolve()
      .then(async () => {
        const snapshots = new Map(),
          cursors = new Set(),
          itemIds = new Set();
        let cursor = null;
        // 用户要求重试旧图片时重读所属真实轮次；最多 12 页，避免服务忽略游标或异常分页拖住页面。
        // 这里只更新同消息、同 source 的媒体映射，绝不合并正文、状态、发送回执或主历史游标。
        for (let page = 0; page < 12 && currentMessageImageOwner(owner); page++) {
          const turn = targetTurns.get(owner.turnId);
          const result = await api(
            "/api/read/history",
            {
              threadId: owner.threadId,
              turnId: owner.turnId,
              itemCursor: cursor,
              turnStatus: turn?.status,
              turnStartedAt: turn?.startedAt,
              turnCompletedAt: turn?.completedAt,
            },
            undefined,
            request.controller.signal,
          );
          if (!currentMessageImageOwner(owner) || request.controller.signal.aborted) return null;
          if (
            result?.scope !== "items" ||
            result.threadId !== owner.threadId ||
            result.turnId !== owner.turnId ||
            !Array.isArray(result.data)
          )
            throw new Error("图片历史返回内容与当前轮次不一致");
          let added = false;
          for (const item of result.data) {
            if (typeof item?.id !== "string") continue;
            if (!itemIds.has(item.id)) {
              itemIds.add(item.id);
              added = true;
            }
            snapshots.set(item.id, item);
          }
          if (
            [...request.targets].every(([id, sources]) =>
              [...sources].every(source => snapshots.get(id)?.remoteImages?.some(asset => asset.source === source)),
            )
          )
            break;
          const next = result.itemsNextCursor;
          if (!added || typeof next !== "string" || !next || next === cursor || cursors.has(next)) break;
          cursors.add(next);
          cursor = next;
        }
        if (!currentMessageImageOwner(owner) || request.controller.signal.aborted) return null;
        const turn = targetTurns.get(owner.turnId);
        if (!turn) return null;
        const beforeVersions = (turn.items || []).map(item => itemMediaReadVersion(item));
        const items = (turn.items || []).map(item =>
          mergeRemoteImageProjection(item, snapshots.get(item.id), item, request.mediaReadVersion),
        );
        if (items.some((item, index) => item !== turn.items[index] || itemMediaReadVersion(item) > beforeVersions[index])) {
          targetTurns.set(owner.turnId, { ...turn, items });
          if (owner.pane) {
            owner.pane.renderMessages?.();
            owner.pane.syncLiveStore?.();
          } else {
            renderMessages();
            rememberTranscript();
          }
        }
        return snapshots;
      })
      .finally(() => {
        if (messageImageRefreshes.get(key) === request) messageImageRefreshes.delete(key);
      });
  }
  if (!request.targets.has(owner.itemId)) request.targets.set(owner.itemId, new Set());
  request.targets.get(owner.itemId).add(owner.source);
  const snapshots = await request.promise;
  if (
    !snapshots ||
    !currentMessageImageOwner(owner) ||
    !snapshots.get(owner.itemId)?.remoteImages?.some(asset => asset.source === owner.source)
  )
    return null;
  return (
    targetTurns
      .get(owner.turnId)
      ?.items?.find(item => item.id === owner.itemId)
      ?.remoteImages?.find(asset => asset.source === owner.source) || null
  );
}
function bindMessageImages(node, mediaVersion = 0) {
  for (const image of node.querySelectorAll(".message-image")) {
    if (mediaVersion > (image.messageImageMediaVersion || 0)) image.messageImageMediaVersion = mediaVersion;
    const link = image.closest(".message-image-link");
    const source = image.getAttribute("data-remote-media");
    if (source && !image.getAttribute("src")) loadAttachmentThumbnail(image, source);
    prepareMessageImage(image);
    const updateLayout = change => {
      const pane = conversationPaneFromNode(image);
      const root = pane ? pane.refs?.messages : $("#messages");
      const visibleRoot = !!(
        root?.isConnected &&
        image.isConnected &&
        root.contains(image) &&
        (!pane || pane.visible) &&
        root.clientHeight > 0
      );
      if (visibleRoot) {
        withStableMessageLayout(root, change, {
          follow: pane
            ? pane.state.followMessages && !pane.composerScroll?.collapsed
            : readMainSessionState().followMessages && !composerScroll?.collapsed,
          // 图片落定改写 .messages.scrollTop 或收缩缓冲时同步刷新宽度锚点抑制窗口，防止拖拽调宽期间误解除锚点锁定。
          onScrollChange: (node, beforeTop, meta) =>
            (pane ? pane.widthAnchor : messagesWidthAnchor)?.noteProgrammaticScroll?.(node, beforeTop, meta),
        });
        if (pane) {
          pane.setHistoryScrollTop?.(root.scrollTop);
          pane.updateScrollControl?.();
        } else {
          getMainConversationPane()?.setHistoryScrollTop?.(root.scrollTop);
          updateScrollControl();
        }
      } else change();
    };
    image.onload = () => updateLayout(() => settleMessageImage(image));
    image.onerror = () => {
      if (retryOriginalImage(image)) return;
      updateLayout(() => {
        settleMessageImage(image);
        const source = image.originalImageSource || link?.getAttribute("href") || image.getAttribute("src");
        const placeholder = element("button", "attachment-placeholder image-load-retry", "重试图片");
        placeholder.type = "button";
        placeholder.title = `图片不可用：${image.alt || "附件"}，点击重新加载`;
        placeholder.setAttribute("aria-label", `重新加载图片：${image.alt || "附件"}`);
        placeholder.messageImageSource = image.getAttribute("data-remote-media") || image.getAttribute("src");
        placeholder.messageImageLabel = image.alt;
        placeholder.messageImageMediaVersion = image.messageImageMediaVersion || 0;
        placeholder.messageImageKey = JSON.stringify([placeholder.messageImageSource, image.alt, link?.getAttribute("href") || ""]);
        placeholder.onclick = async () => {
          if (!placeholder.isConnected || placeholder.disabled) return;
          const owner = messageImageOwner(placeholder, source);
          placeholder.disabled = true;
          placeholder.setAttribute("aria-busy", "true");
          prepareRemoteTunnelAccess();
          try {
            const asset = owner ? await refreshMessageImageAsset(owner) : { url: source };
            if (!placeholder.isConnected || (owner && !currentMessageImageOwner(owner)) || !asset) return;
            const retry = messageImage(asset, image.alt, source);
            if (retry) placeholder.replaceWith(retry);
          } catch (error) {
            if (placeholder.isConnected && (!owner || currentMessageImageOwner(owner)))
              placeholder.title = `图片暂未恢复：${error.message}，点击重试`;
          } finally {
            placeholder.disabled = false;
            placeholder.setAttribute("aria-busy", "false");
          }
        };
        image.closest(".message-image-link")?.replaceWith(placeholder);
      });
    };
    if (
      link &&
      (/^\/api\/images\/[A-Za-z0-9_-]{20,128}$/.test(link.getAttribute("href") || "") || safeInlineImageSource(image.getAttribute("src")))
    ) {
      bindImageContextMenu(link, image);
      // 用户要求减少会话正文鼠标悬停时弹出的默认 title，图片链接改由 aria-label 提供无障碍名称。
      link.setAttribute("aria-label", image.alt ? `预览图片：${image.alt}` : "预览图片");
      link.onclick = event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        openImagePreview(link, image);
      };
    }
  }
}
export function messageImage(asset, label, inlineSource, previous) {
  const remoteUrl = /^\/api\/images\/[A-Za-z0-9_-]{20,128}$/.test(asset?.url || "") ? asset.url : null;
  const desktopUrl =
    typeof inlineSource === "string" &&
    (inlineSource.startsWith("/api/input-files/") || inlineSource.startsWith("/api/desktop/input-files/")) &&
    desktopImagePattern.test(inlineSource)
      ? inlineSource
      : null;
  const source = remoteUrl || desktopUrl || safeInlineImageSource(inlineSource);
  if (!source) return null;
  const caption = label || "图片附件";
  const mediaVersion = assetMediaReadVersion(asset);
  // 内联图片在服务重启后经内容哈希重新注册仍保留同一 URL；
  // 只有服务端完成更新一轮历史读取（mediaVersion 推进）时，才放弃旧的“重试图片”失败占位并重新加载，
  // 避免流式重绘反复触发 404，也避免缓存先 404 后永远卡死在失败按钮。
  const staleRetryPlaceholder =
    !!previous?.classList?.contains("image-load-retry") && mediaVersion > (previous.messageImageMediaVersion || 0);
  if (previous?.messageImageSource === source && previous.messageImageLabel === caption && !staleRetryPlaceholder) return previous;
  const link = element(remoteUrl ? "a" : "button", "message-image-link"),
    image = element("img", "message-image");
  link.messageImageSource = source;
  link.messageImageLabel = caption;
  image.messageImageMediaVersion = mediaVersion;
  if (remoteUrl) {
    link.href = remoteUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  } else link.type = "button";
  image.alt = caption;
  image.loading = "lazy";
  image.decoding = "async";
  loadAttachmentThumbnail(image, source);
  link.append(image);
  if (desktopUrl) {
    // 本机暂存原图缩略图同样支持右键“复制图片”，与普通消息图片及放大预览保持一致。
    bindImageContextMenu(link, image);
    link.setAttribute("aria-label", image.alt ? `预览图片：${image.alt}` : "预览图片");
    link.onclick = () => openImagePreview(link, image);
  } else bindMessageImages(link, mediaVersion);
  return link;
}
const MEDIA_PRESERVE_SELECTOR = ".message-image,.attachment-placeholder,.mermaid-block,.message-video-preview";
const BLOCK_MEDIA_PRESERVE_SELECTOR = ".message-image,.image-load-retry,.mermaid-block,.message-video-preview";
const streamWordSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;
const streamGraphemeSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const GRAPHEME_EXTEND_RE = /[\p{M}\p{Emoji_Modifier}\u200D\uFE0E\uFE0F]/u;

function alignGraphemeCutStart(text, cut) {
  if (cut <= 0 || cut >= text.length) return cut;
  const prevCode = text.charCodeAt(cut - 1);
  const nextCode = text.charCodeAt(cut);
  const needsCheck =
    (prevCode >= 0xd800 && prevCode <= 0xdbff) ||
    prevCode === 0x200d ||
    (nextCode >= 0xdc00 && nextCode <= 0xdfff) ||
    nextCode === 0x200d ||
    nextCode === 0xfe0e ||
    nextCode === 0xfe0f ||
    GRAPHEME_EXTEND_RE.test(text[cut]);
  if (!needsCheck) return cut;
  if (streamGraphemeSegmenter) {
    const windowStart = Math.max(0, cut - 32);
    const localCut = cut - windowStart;
    for (const seg of streamGraphemeSegmenter.segment(text.slice(windowStart, Math.min(text.length, cut + 16)))) {
      if (seg.index < localCut && seg.index + seg.segment.length > localCut) {
        return windowStart + seg.index;
      }
      if (seg.index >= localCut) break;
    }
  }
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) return cut - 1;
  return cut;
}

function splitStreamFadeSegments(text) {
  if (!text) return [];
  if (streamWordSegmenter) return [...streamWordSegmenter.segment(text)].map(part => part.segment);
  return text.match(/\S+|\s+/gu) || [text];
}

function unwrapStreamFadeSpans(root) {
  if (!root?.querySelectorAll) return;
  const spans = [...root.querySelectorAll(".stream-token-fade")];
  if (!spans.length) return;
  for (const span of spans) span.replaceWith(document.createTextNode(span.textContent || ""));
  root.normalize?.();
}

// 用户确认（D2 / D4）：仅对尾部活动块的新增词元执行 0.35s 纯 opacity 渐显；
// 跳过代码块 <pre>、按钮与系统减少动态效果模式，并在单帧新增段过多时退化为整段单 span 防低端机 DOM 膨胀。
function applyStreamWordFadeIn(root, prevPlainLen) {
  const reduced = prefersReducedMotion();
  const hidden = typeof document !== "undefined" && document.hidden === true;
  if (!root || reduced || hidden || typeof document.createTreeWalker !== "function") return false;
  if (root.matches?.(".code-block") || root.querySelector?.("pre")) return false;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const targets = [];
  let seen = 0;
  let current;
  while ((current = walker.nextNode())) {
    const text = current.nodeValue || "";
    const len = text.length;
    if (!current.parentElement?.closest?.("pre,button,.copy-code")) {
      if (seen + len > prevPlainLen) {
        targets.push({ node: current, cut: Math.max(0, prevPlainLen - seen) });
      }
    }
    seen += len;
  }
  if (!targets.length) return false;
  let totalAddedChars = 0;
  for (const target of targets) totalAddedChars += (target.node.nodeValue || "").length - target.cut;
  const collapseSingleSpan = totalAddedChars > 320;
  let animated = false;
  for (const { node: textNode, cut } of targets) {
    const full = textNode.nodeValue || "";
    const safeCut = alignGraphemeCutStart(full, cut);
    const before = full.slice(0, safeCut);
    const added = full.slice(safeCut);
    if (!added) continue;
    const frag = document.createDocumentFragment();
    if (before) frag.append(document.createTextNode(before));
    if (collapseSingleSpan) {
      if (added.trim()) {
        const span = document.createElement("span");
        span.className = "stream-token-fade";
        span.textContent = added;
        frag.append(span);
        animated = true;
      } else frag.append(document.createTextNode(added));
    } else {
      for (const segment of splitStreamFadeSegments(added)) {
        if (!segment.trim()) frag.append(document.createTextNode(segment));
        else {
          const span = document.createElement("span");
          span.className = "stream-token-fade";
          span.textContent = segment;
          frag.append(span);
          animated = true;
        }
      }
    }
    textNode.replaceWith(frag);
  }
  return animated;
}

function nodeHasStaleRetryPlaceholder(node, mediaVersion) {
  return (
    mediaVersion > 0 &&
    [...node.querySelectorAll(".attachment-placeholder.image-load-retry")].some(
      button => (button.messageImageMediaVersion || 0) < mediaVersion,
    )
  );
}

function mediaNodeKeys(parent) {
  if (parent.nodeType !== Node.ELEMENT_NODE) return "";
  const elements = parent.matches(MEDIA_PRESERVE_SELECTOR) ? [parent] : [...parent.querySelectorAll(MEDIA_PRESERVE_SELECTOR)];
  const keys = elements.flatMap(image =>
    image.messageImageKey
      ? [image.messageImageKey]
      : image.matches(".message-video-preview")
        ? [
            JSON.stringify([
              "video",
              image.querySelector("img")?.getAttribute("data-remote-media") || image.querySelector("img")?.getAttribute("src"),
              image.textContent,
            ]),
          ]
        : image.matches(".mermaid-block")
          ? [JSON.stringify(["mermaid", image.querySelector("pre code")?.textContent])]
          : image.matches(".message-image")
            ? [
                JSON.stringify([
                  image.getAttribute("data-remote-media") || image.getAttribute("src"),
                  image.alt,
                  image.closest(".message-image-link")?.getAttribute("href") || "",
                ]),
              ]
            : [],
  );
  return keys.length ? JSON.stringify(keys) : "";
}

function reconcileMediaPreserving(target, source, mediaVersion) {
  const previous = [...target.childNodes],
    children = [];
  for (const child of [...source.childNodes]) {
    const key = mediaNodeKeys(child);
    const index = key
      ? previous.findIndex(
          node =>
            (node.nodeName === child.nodeName || node.messageImageKey) &&
            !(node.classList?.contains("image-load-retry") && (node.messageImageMediaVersion || 0) < mediaVersion) &&
            mediaNodeKeys(node) === key,
        )
      : -1;
    const current = index < 0 ? null : previous.splice(index, 1)[0];
    if (!current) {
      children.push(child);
      continue;
    }
    if (!current.messageImageKey && !current.matches(".message-image,.mermaid-block,.message-video-preview")) {
      for (const attribute of [...current.attributes]) if (!child.hasAttribute(attribute.name)) current.removeAttribute(attribute.name);
      for (const attribute of child.attributes)
        if (current.getAttribute(attribute.name) !== attribute.value) current.setAttribute(attribute.name, attribute.value);
      reconcileMediaPreserving(current, child, mediaVersion);
    }
    children.push(current);
  }
  const retained = new Set(children);
  // 移动图片的祖先也可能重新加载图片，先移除不再使用的兄弟节点。
  for (const child of [...target.childNodes]) if (!retained.has(child)) child.remove();
  reconcileChildren(target, children);
}

function resolveFileActions(options = null) {
  return typeof options?.fileActions === "function"
    ? options.fileActions()
    : options?.fileActions ||
        localFileReferenceActions({
          openFile: (path, line) => sessionTools?.openFile(path, line),
        });
}

function buildMarkdownRenderOptions(options = {}, fileActions = null) {
  if (options?.inline || options?.fileDocument) return options;
  if (typeof fileActions?.canVerifyPaths !== "function" || !fileActions.canVerifyPaths()) return options;
  return {
    ...options,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: (path, resolveOptions) =>
      (typeof fileActions.resolveImplicitFileRef === "function"
        ? fileActions.resolveImplicitFileRef(path, resolveOptions)
        : fileActions.peekPathExists?.(path, resolveOptions)) ?? null,
  };
}

const scheduledPendingSettles = new Map();

function isSettledPathVerdict(verdict) {
  return typeof verdict === "boolean" || (verdict !== null && typeof verdict === "object" && typeof verdict.exists === "boolean");
}

function isPositiveSettledVerdict(verdict) {
  return verdict === true || (verdict !== null && typeof verdict === "object" && verdict.exists === true);
}

function flushScheduledPendingSettles(scrollKey) {
  const bucket = scheduledPendingSettles.get(scrollKey);
  if (!bucket) return;
  scheduledPendingSettles.delete(scrollKey);
  const { scrollRoot, pane, items } = bucket;
  const work = [];
  for (const entry of items) {
    if (!entry.el?.isConnected || !entry.el.hasAttribute?.("data-pending-file-path")) continue;
    if (entry.el.closest?.("[data-streaming-active-block='true']")) continue;
    if (entry.ownerKey && typeof entry.fileActions?.ownsKey === "function" && !entry.fileActions.ownsKey(entry.ownerKey)) {
      continue;
    }
    work.push(entry);
  }
  if (!work.length) return;
  const apply = () => {
    const mentionContainers = new Set();
    for (const entry of work) {
      const mentionParent =
        entry.el.dataset?.pendingFileMention === "true" ? entry.el.closest?.(".markdown,.markdown-inline") || entry.el.parentNode : null;
      const settled = settlePendingFileReference(entry.el, entry.verdict, {
        ...entry.fileActions,
        onUnresolvedFileMention: bindUnresolvedFileMentionNode,
      });
      if (settled && mentionParent) mentionContainers.add(mentionParent);
    }
    for (const container of mentionContainers) {
      enhanceMessageFileMentions(container);
    }
  };
  const hasScrollUpgrade = !!(
    scrollRoot?.isConnected &&
    (!pane || pane.visible) &&
    scrollRoot.clientHeight > 0 &&
    work.some(entry => isPositiveSettledVerdict(entry.verdict) && scrollRoot.contains(entry.el))
  );
  if (hasScrollUpgrade) {
    withStableMessageLayout(scrollRoot, apply, {
      follow: pane
        ? pane.state.followMessages && !pane.composerScroll?.collapsed
        : readMainSessionState().followMessages && !composerScroll?.collapsed,
      onScrollChange: (root, beforeTop, meta) =>
        (pane ? pane.widthAnchor : messagesWidthAnchor)?.noteProgrammaticScroll?.(root, beforeTop, meta),
    });
    if (pane) {
      pane.setHistoryScrollTop?.(scrollRoot.scrollTop);
      pane.updateScrollControl?.();
    } else {
      getMainConversationPane()?.setHistoryScrollTop?.(scrollRoot.scrollTop);
      updateScrollControl();
    }
  } else {
    apply();
  }
}

function enqueueSettledPendingNodes(nodes, verdictOf, fileActions, { ownerKey = null, immediate = false } = {}) {
  const work = [];
  for (const el of nodes) {
    const attached = el?.isConnected || (immediate && !!el?.parentNode);
    if (!attached || !el.hasAttribute?.("data-pending-file-path")) continue;
    if (el.closest?.("[data-streaming-active-block='true']")) continue;
    const verdict = verdictOf(el.dataset?.pendingFilePath || "", el);
    if (!isSettledPathVerdict(verdict)) continue;
    work.push({ el, verdict, fileActions, ownerKey });
  }
  if (!work.length) return;
  if (immediate) {
    // 同步命中缓存分支（含尚未挂载进 document 的新块/气泡）：直接就地定态，避免先落 pending 再异步闪烁。
    const mentionContainers = new Set();
    for (const entry of work) {
      const mentionParent =
        entry.el.dataset?.pendingFileMention === "true" ? entry.el.closest?.(".markdown,.markdown-inline") || entry.el.parentNode : null;
      const settled = settlePendingFileReference(entry.el, entry.verdict, {
        ...entry.fileActions,
        allowDetached: true,
        onUnresolvedFileMention: bindUnresolvedFileMentionNode,
      });
      if (settled && mentionParent) mentionContainers.add(mentionParent);
    }
    for (const container of mentionContainers) {
      enhanceMessageFileMentions(container);
    }
    return;
  }
  for (const entry of work) {
    const pane = conversationPaneFromNode(entry.el);
    const candidateScrollRoot = pane ? pane.refs?.messages : $("#messages");
    // 仅当节点确实位于消息滚动容器内时才归入滚动稳定桶；审批卡片等非 .messages 区域独立成桶，避免与消息区混桶干扰滚动锚定。
    const scrollRoot = candidateScrollRoot?.contains?.(entry.el) ? candidateScrollRoot : null;
    const scrollKey = scrollRoot || "__non_scroll__";
    let bucket = scheduledPendingSettles.get(scrollKey);
    if (!bucket) {
      bucket = { scrollRoot, pane: scrollRoot ? pane : null, items: [] };
      scheduledPendingSettles.set(scrollKey, bucket);
      Promise.resolve().then(() => flushScheduledPendingSettles(scrollKey));
    }
    bucket.items.push(entry);
  }
}

function resolvePendingFileReferences(container, fileActions) {
  if (
    !container?.querySelectorAll ||
    typeof fileActions?.probePaths !== "function" ||
    !fileActions.canVerifyPaths?.() ||
    !fileActions.isOwnerReady?.()
  )
    return;
  const pendingNodes = [...container.querySelectorAll("[data-pending-file-path]")].filter(
    el => !el.closest?.("[data-streaming-active-block='true']"),
  );
  if (!pendingNodes.length) return;
  const capturedOwnerKey = fileActions.getOwnerKey?.() || null;
  const cachedByNode = new Map();
  const mentionNodes = [];
  const mentionPaths = new Set();
  const ordinaryNodes = [];
  const ordinaryPaths = new Set();
  for (const el of pendingNodes) {
    const path = el.dataset?.pendingFilePath || "";
    if (!path) continue;
    const isMention = el.dataset?.pendingFileMention === "true";
    // 严格拆分两桶探活与缓存：@ 提及走 withDirs（includeDirectories: true），
    // 普通隐式路径走 fileOnly（includeDirectories: false），恢复 harness_roots 与工作区外绝对路径探测。
    const cached = fileActions.peekPathExists?.(path, { includeDirectories: isMention });
    if (isSettledPathVerdict(cached)) {
      cachedByNode.set(el, cached);
    } else if (isMention) {
      mentionNodes.push(el);
      mentionPaths.add(path);
    } else {
      ordinaryNodes.push(el);
      ordinaryPaths.add(path);
    }
  }
  if (cachedByNode.size) {
    enqueueSettledPendingNodes([...cachedByNode.keys()], (_path, el) => cachedByNode.get(el), fileActions, {
      ownerKey: capturedOwnerKey,
      immediate: true,
    });
  }
  if (!mentionPaths.size && !ordinaryPaths.size) return;
  const mentionProbe = mentionPaths.size
    ? Promise.resolve(fileActions.probePaths([...mentionPaths], { includeKinds: true })).catch(() => null)
    : Promise.resolve(null);
  const ordinaryProbe = ordinaryPaths.size
    ? Promise.resolve(fileActions.probePaths([...ordinaryPaths])).catch(() => null)
    : Promise.resolve(null);
  void Promise.all([mentionProbe, ordinaryProbe]).then(([mentionResults, ordinaryResults]) => {
    if (capturedOwnerKey && typeof fileActions.ownsKey === "function" && !fileActions.ownsKey(capturedOwnerKey)) return;
    if (mentionNodes.length && mentionResults instanceof Map && mentionResults.size) {
      enqueueSettledPendingNodes(mentionNodes, path => mentionResults.get(path), fileActions, {
        ownerKey: capturedOwnerKey,
        immediate: false,
      });
    }
    if (ordinaryNodes.length && ordinaryResults instanceof Map && ordinaryResults.size) {
      enqueueSettledPendingNodes(
        ordinaryNodes,
        path => {
          const raw = ordinaryResults.get(path);
          if (raw !== null && typeof raw === "object") return raw.exists === true && raw.kind !== "directory";
          return raw;
        },
        fileActions,
        {
          ownerKey: capturedOwnerKey,
          immediate: false,
        },
      );
    }
  });
}

export function resolvePendingFileReferencesInRoot(root, options = null) {
  if (!root?.querySelector?.("[data-pending-file-path]")) return;
  const fileActions = resolveFileActions(options);
  resolvePendingFileReferences(root, fileActions);
}

function bindUnresolvedFileMentionNode(node, displayPath = "") {
  if (!node || node.dataset?.unresolvedFileMentionBound === "true" || typeof node.addEventListener !== "function") return;
  node.dataset.unresolvedFileMentionBound = "true";
  const pathLabel =
    displayPath ||
    (node.dataset?.fileMentionDir === "true" && node.dataset?.fileMentionPath
      ? `${node.dataset.fileMentionPath}/`
      : node.dataset?.fileMentionPath || "");
  node.addEventListener("click", event => {
    if (event.button > 0) return;
    const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
    if (sel && !sel.isCollapsed) return;
    event.preventDefault();
    event.stopPropagation();
    // 历史已删除/不存在的行内工作区文件提及：点击给予温和提示而非错误红弹窗。
    notice(`文件当前不存在于工作区：${pathLabel}`);
  });
}

// 用户拍板方案 A1（2026-12-08）：刷新当前气泡子树内全部行内 `@path` 芯片的 14×14px 线性图标与同消息重名消歧前缀，
// 保持与编辑区 .inline-file 100% 视觉同款；已不存在节点绑定温和点击提示。
function enhanceMessageFileMentions(container) {
  if (!container?.querySelectorAll) return;
  const mentionNodes = [...container.querySelectorAll(".message-file-mention[data-file-mention-path]")];
  if (!mentionNodes.length) return;
  const displayMap = computeFileMentionDisplayMap(
    mentionNodes.map(node => ({
      path: node.dataset?.fileMentionPath || "",
      isDir: node.dataset?.fileMentionDir === "true",
    })),
  );
  for (const node of mentionNodes) {
    const path = node.dataset?.fileMentionPath || "";
    const isDir = node.dataset?.fileMentionDir === "true";
    const displayPath = path ? (isDir ? `${path}/` : path) : "";
    const display = displayMap.get(path);
    const desiredIcon = isDir ? "folderClosed" : "document";
    const existingIcons = [...(node.querySelectorAll?.(".inline-file-icon") || [])];
    const primaryIcon = existingIcons[0] || null;
    for (let idx = 1; idx < existingIcons.length; idx++) existingIcons[idx].remove?.();
    if (!primaryIcon) {
      const iconEl = icon(desiredIcon);
      iconEl.className = "inline-file-icon";
      if (iconEl.dataset) iconEl.dataset.fileMentionIcon = desiredIcon;
      node.prepend(iconEl);
    } else if (primaryIcon.dataset?.fileMentionIcon !== desiredIcon) {
      const nextIcon = icon(desiredIcon);
      nextIcon.className = "inline-file-icon";
      if (nextIcon.dataset) nextIcon.dataset.fileMentionIcon = desiredIcon;
      primaryIcon.replaceWith(nextIcon);
    }
    let nameEl = node.querySelector?.(".inline-file-name");
    if (!nameEl) {
      nameEl = element("span", "inline-file-name");
      node.append(nameEl);
    }
    if (display) {
      const expectedKey = `${display.prefix}\0${display.base}`;
      if (nameEl.dataset?.displayKey !== expectedKey) {
        if (nameEl.dataset) nameEl.dataset.displayKey = expectedKey;
        nameEl.textContent = "";
        if (display.prefix) {
          nameEl.append(element("span", "inline-file-dir-prefix", display.prefix));
        }
        if (display.base) {
          nameEl.append(document.createTextNode(display.base));
        }
      }
    }
    if (node.tagName === "SPAN" && node.dataset?.fileMentionUnresolved === "true") {
      bindUnresolvedFileMentionNode(node, displayPath);
    }
  }
}

// 用户要求（2026-12-09）：已发送用户消息中的行内短引用芯片与编辑区保持同款视觉，
// 前置 14×14px 语义图标并支持点击或键盘 Enter/Space 跳转定位原消息（含 6px 位移与划词选区防误触守卫）。
function enhanceMessageInlineQuotes(container, options = null) {
  if (!container?.querySelectorAll) return;
  const quoteNodes = [...container.querySelectorAll(".message-inline-quote[data-inline-quote-index]")];
  if (!quoteNodes.length) return;
  const quotes = Array.isArray(options?.inlineQuotes) ? options.inlineQuotes : [];
  const pane = options?.quotePane || null;
  for (const node of quoteNodes) {
    const idx = Number(node.dataset?.inlineQuoteIndex);
    const quote = Number.isInteger(idx) && idx >= 0 ? quotes[idx] : null;
    if (!quote) continue;
    const kind = quote.kind === "code" ? "code" : "message";
    const role = typeof quote.role === "string" ? quote.role : "";
    const text = (typeof quote.text === "string" && quote.text.trim()) || quotePreviewText(quote);
    node.dataset.kind = kind;
    if (role) node.dataset.role = role;
    if (text) node.dataset.inlineQuoteText = text;
    if (quote.sourceMessageId) node.dataset.inlineQuoteSourceMessageId = String(quote.sourceMessageId);
    if (quote.sourceThreadId) node.dataset.inlineQuoteSourceThreadId = String(quote.sourceThreadId);
    if (quote.language) node.dataset.inlineQuoteLanguage = String(quote.language);
    node.setAttribute("role", "button");
    node.tabIndex = 0;
    node.setAttribute("aria-label", `定位引用 ${text || "内容"}`);
    if (text) node.title = text;

    const desiredIcon = quoteIconName({ kind, role });
    const existingIcons = [...(node.querySelectorAll?.(".inline-quote-icon") || [])];
    const primaryIcon = existingIcons[0] || null;
    for (let i = 1; i < existingIcons.length; i++) existingIcons[i].remove?.();
    if (!primaryIcon) {
      const iconEl = icon(desiredIcon);
      iconEl.className = "inline-quote-icon";
      if (iconEl.dataset) iconEl.dataset.quoteIcon = desiredIcon;
      node.prepend(iconEl);
    } else if (primaryIcon.dataset?.quoteIcon !== desiredIcon) {
      const nextIcon = icon(desiredIcon);
      nextIcon.className = "inline-quote-icon";
      if (nextIcon.dataset) nextIcon.dataset.quoteIcon = desiredIcon;
      primaryIcon.replaceWith(nextIcon);
    }

    if (node.dataset.inlineQuoteBound !== "true" && typeof node.addEventListener === "function") {
      node.dataset.inlineQuoteBound = "true";
      let pointerDown = null;
      node.addEventListener("pointerdown", event => {
        if (event.isPrimary === false || event.button !== 0) return;
        pointerDown = { x: event.clientX, y: event.clientY };
      });
      node.addEventListener("click", event => {
        if (event.button > 0) return;
        const down = pointerDown;
        pointerDown = null;
        if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6) return;
        const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
        if (sel && !sel.isCollapsed) return;
        event.preventDefault();
        event.stopPropagation();
        void locateQuoteTarget(quote, { pane });
      });
      node.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          event.stopPropagation();
          void locateQuoteTarget(quote, { pane });
        }
      });
    }
  }
}

function bindMarkdownSubtree(container, mediaVersion, options = null, { fileActions = null, streaming = false } = {}) {
  const actions = fileActions || resolveFileActions(options);
  for (const reference of container.querySelectorAll(".message-skill-reference")) {
    const rawPath = reference.title || "";
    const displayName = reference.textContent;
    const rawName = reference.dataset?.skillName || displayName;
    const skill = skillToken({ name: rawName, path: rawPath, displayName });
    skill.classList.add("message-skill");
    // 正文 Skill 胶囊已直接展示名称，移除原生 title 避免冗余悬停提示，保留 aria-label。
    skill.removeAttribute("title");
    // 用户要求参考 Codex App：用户气泡中的有效 Codex Skill 标签支持点击打开对应 SKILL.md（PC 打开右侧文件标签，手机打开预览页），
    // 并通过位移与选区折叠守卫避免划词复制气泡文本时误触打开文件；优先走专用 openSkillFile 通道以兼容 UNC/扩展路径与字面 %/#。
    const skillOpener =
      typeof actions?.openSkillFile === "function"
        ? actions.openSkillFile
        : typeof actions?.openFile === "function"
          ? actions.openFile
          : null;
    if (skill.dataset?.skillOpenable === "true" && skillOpener && typeof skill.addEventListener === "function") {
      const targetPath = normalizeSkillFilePath(rawPath);
      skill.dataset.skillInteractive = "true";
      let pointerDown = null;
      skill.addEventListener("pointerdown", event => {
        if (event.isPrimary === false || event.button !== 0) return;
        pointerDown = { x: event.clientX, y: event.clientY };
      });
      skill.addEventListener("click", event => {
        if (event.button > 0) return;
        const down = pointerDown;
        pointerDown = null;
        if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6) return;
        const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
        if (sel && !sel.isCollapsed) return;
        event.preventDefault();
        event.stopPropagation();
        void skillOpener(targetPath);
      });
    }
    reference.replaceWith(skill);
  }
  for (const copy of container.querySelectorAll(".copy-code")) {
    copy.onclick = () => copyText(copy.closest(".code-block").querySelector("code").textContent);
  }
  enhanceMessageFileMentions(container);
  enhanceMessageInlineQuotes(container, options);
  bindLocalFileReferences(container, actions);
  bindMessageImages(container, mediaVersion);
  bindMessageVideos(container, prepareRemoteTunnelAccess);
  if (!streaming) resolvePendingFileReferences(container, actions);
}

function renderMarkdownBlocksIncremental(node, text, remoteImages, options, mediaVersion, streaming) {
  const fileActions = resolveFileActions(options);
  const renderOptions = buildMarkdownRenderOptions(options, fileActions);
  const displaySource = streaming ? stabilizeStreamingMarkdown(text) : String(text ?? "");
  const plan = markdownBlocks(displaySource, remoteImages, renderOptions);
  if (!plan) return false;
  const optionsKey = JSON.stringify([
    !!renderOptions?.userMessage,
    !!renderOptions?.fileDocument,
    !!renderOptions?.verifyImplicitFileRefs,
    (remoteImages || []).map(img => [img?.source || "", img?.url || ""]),
    (renderOptions?.remoteVideos || []).map(video => [video?.source || "", video?.url || ""]),
  ]);
  let cache = node._streamBlockCache;
  let linksChanged = false;
  let optionsChanged = false;
  let verifyModeChanged = false;
  const verifyImplicit = !!renderOptions?.verifyImplicitFileRefs;
  if (!cache) {
    // 首次进入增量模式时清空旧静态 DOM 并建立块缓存。
    if (node.childNodes.length) node.replaceChildren();
    cache = { linksKey: plan.linksKey, mediaVersion, optionsKey, verifyImplicit, entries: [] };
    node._streamBlockCache = cache;
  } else {
    // 增量期间引用定义、媒体版本或选项变化时绝不整树 replaceChildren()，将失效范围精准下沉到受影响的块，
    // 从而保全前置已渲染的 Mermaid SVG、图片与划词选区，并让 nodeHasStaleRetryPlaceholder 局部刷新真正生效。
    linksChanged = cache.linksKey !== plan.linksKey;
    optionsChanged = cache.optionsKey !== optionsKey;
    verifyModeChanged = cache.verifyImplicit !== verifyImplicit;
    cache.linksKey = plan.linksKey;
    cache.mediaVersion = mediaVersion;
    cache.optionsKey = optionsKey;
    cache.verifyImplicit = verifyImplicit;
  }
  const blocks = plan.blocks;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const isLast = i === blocks.length - 1;
    const isActiveStreamingBlock = streaming && isLast;
    const prev = cache.entries[i];
    const blockAffectedByLinks = linksChanged && block.raw.includes("[");
    const blockAffectedByOptions =
      verifyModeChanged ||
      (optionsChanged &&
        (block.raw.includes("![") ||
          block.raw.includes("](") ||
          !!prev?.el?.matches?.(BLOCK_MEDIA_PRESERVE_SELECTOR) ||
          !!prev?.el?.querySelector?.(BLOCK_MEDIA_PRESERVE_SELECTOR)));
    if (
      prev &&
      prev.raw === block.raw &&
      prev.el?.parentNode === node &&
      !blockAffectedByLinks &&
      !blockAffectedByOptions &&
      !nodeHasStaleRetryPlaceholder(prev.el, mediaVersion)
    ) {
      // 稳定前缀块 DOM 冻结零重建：保护划词选区、代码横向滚动与 Mermaid 图表；
      // 当块从尾部滑入稳定前缀或流式结束时，原位剥离临时渐显 span 并补触发待校验路径探测。
      if (!isActiveStreamingBlock) {
        if (prev.hasFade) {
          unwrapStreamFadeSpans(prev.el);
          prev.hasFade = false;
        }
        if (prev.el.dataset?.streamingActiveBlock === "true") {
          delete prev.el.dataset.streamingActiveBlock;
          resolvePendingFileReferences(prev.el, fileActions);
        }
      }
      continue;
    }
    const html = block.renderHtml();
    const template = document.createElement("template");
    template.innerHTML = html;
    let fresh;
    if (template.content.childElementCount === 1) {
      fresh = template.content.firstElementChild;
    } else if (template.content.childNodes.length) {
      fresh = document.createElement("div");
      fresh.className = "markdown-stream-block";
      fresh.append(template.content);
    } else {
      if (prev?.el?.parentNode === node) prev.el.remove();
      cache.entries[i] = { raw: block.raw, el: null, plainLen: 0, hasFade: false };
      continue;
    }
    const prevPlainLen = prev ? prev.plainLen : 0;
    // Mermaid 围栏闭合后若仅末尾追加换行改变了 token.raw，源码未变则直接原位保留整个 .mermaid-block 节点，防止已渲染 SVG 闪烁重建。
    if (prev?.el?.parentNode === node && prev.el.matches?.(".mermaid-block") && fresh.matches?.(".mermaid-block")) {
      const prevCode = prev.el.querySelector?.("pre code")?.textContent;
      const freshCode = fresh.querySelector?.("pre code")?.textContent;
      if (prevCode != null && prevCode === freshCode) {
        if (!isActiveStreamingBlock && prev.el.dataset?.streamingActiveBlock === "true") {
          delete prev.el.dataset.streamingActiveBlock;
        }
        cache.entries[i] = { raw: block.raw, el: prev.el, plainLen: prev.plainLen, hasFade: false };
        continue;
      }
    }
    const canPreserveMediaInPlace =
      prev?.el?.parentNode === node && prev.el.nodeName === fresh.nodeName && prev.el.querySelector?.(BLOCK_MEDIA_PRESERVE_SELECTOR);
    if (canPreserveMediaInPlace) {
      reconcileMediaPreserving(prev.el, fresh, mediaVersion);
      if (isActiveStreamingBlock) prev.el.dataset.streamingActiveBlock = "true";
      else delete prev.el.dataset.streamingActiveBlock;
      bindMarkdownSubtree(prev.el, mediaVersion, options, { fileActions, streaming: isActiveStreamingBlock });
      cache.entries[i] = {
        raw: block.raw,
        el: prev.el,
        plainLen: (prev.el.textContent || "").length,
        hasFade: false,
      };
      continue;
    }
    if (isActiveStreamingBlock) fresh.dataset.streamingActiveBlock = "true";
    else delete fresh.dataset.streamingActiveBlock;
    if (prev?.el?.parentNode === node) {
      prev.el.replaceWith(fresh);
    } else {
      const anchor = cache.entries.slice(i + 1).find(entry => entry?.el?.parentNode === node)?.el || null;
      node.insertBefore(fresh, anchor);
    }
    bindMarkdownSubtree(fresh, mediaVersion, options, { fileActions, streaming: isActiveStreamingBlock });
    const nextPlainLen = (fresh.textContent || "").length;
    const hasFade = isActiveStreamingBlock && nextPlainLen > prevPlainLen ? applyStreamWordFadeIn(fresh, prevPlainLen) : false;
    cache.entries[i] = { raw: block.raw, el: fresh, plainLen: nextPlainLen, hasFade };
  }
  while (cache.entries.length > blocks.length) {
    const removed = cache.entries.pop();
    if (removed?.el?.parentNode === node) removed.el.remove();
  }
  if (!streaming) {
    for (const active of node.querySelectorAll?.("[data-streaming-active-block='true']") || []) {
      delete active.dataset.streamingActiveBlock;
    }
    // 流式收尾：前缀块原位保留无闪烁，同时清理缓存标记与记录稳定签名供静态短路，并补触发尾部待校验路径探测。
    node._streamBlockCache = null;
    node.markdownHtml = null;
    node._finalizedStreamKey = JSON.stringify([displaySource, mediaVersion, markdownRenderVersion, optionsKey]);
    node._renderedSourceKey = node._finalizedStreamKey;
    resolvePendingFileReferences(node, fileActions);
  } else {
    node.markdownHtml = null;
    node._finalizedStreamKey = null;
    node._renderedSourceKey = null;
  }
  return true;
}

export function setMarkdown(node, text, remoteImages = [], options = {}) {
  node.markdownSource = { text, remoteImages, options };
  scheduleMermaidBlocks();
  const mediaVersion = remoteImagesMediaVersion(remoteImages);
  const streaming = options?.streaming === true && !options?.inline && !options?.userMessage;
  if (streaming || (node._streamBlockCache && !options?.inline && !options?.userMessage)) {
    if (renderMarkdownBlocksIncremental(node, text, remoteImages, options, mediaVersion, streaming)) {
      return;
    }
  }
  const fileActions = !options?.inline && !options?.fileDocument ? resolveFileActions(options) : null;
  const renderOptions = fileActions ? buildMarkdownRenderOptions(options, fileActions) : options;
  const finalizedOptionsKey = JSON.stringify([
    !!renderOptions?.userMessage,
    !!renderOptions?.fileDocument,
    !!renderOptions?.verifyImplicitFileRefs,
    (remoteImages || []).map(img => [img?.source || "", img?.url || ""]),
    (renderOptions?.remoteVideos || []).map(video => [video?.source || "", video?.url || ""]),
  ]);
  const rendererReady = isMarkdownRendererReady();
  const finalizedKey =
    rendererReady && !options?.inline && !options?.userMessage
      ? JSON.stringify([String(text ?? ""), mediaVersion, markdownRenderVersion, finalizedOptionsKey])
      : null;
  const staticSourceKey =
    rendererReady && !options?.inline && !streaming
      ? JSON.stringify([
          String(text ?? ""),
          mediaVersion,
          markdownRenderVersion,
          finalizedOptionsKey,
          options?.userMessage ? [skillRenderVersion, Boolean(options?.skillLink)] : null,
          Array.isArray(options?.skills)
            ? options.skills.map(skill => [skill?.name || "", skill?.path || "", skill?.displayName || ""])
            : null,
          Array.isArray(options?.slashSkills)
            ? options.slashSkills.map(skill => [skill?.command || skill?.name || "", skill?.path || "", skill?.displayName || ""])
            : null,
          Array.isArray(options?.inlineQuotes)
            ? options.inlineQuotes.map(q => [
                q?.id || "",
                q?.kind || "",
                q?.role || "",
                q?.preview || q?.text || "",
                q?.promptRange || null,
              ])
            : null,
        ])
      : null;
  const hasStaleRetryPlaceholder = nodeHasStaleRetryPlaceholder(node, mediaVersion);
  if (
    ((finalizedKey && node._finalizedStreamKey === finalizedKey) || (staticSourceKey && node._renderedSourceKey === staticSourceKey)) &&
    !hasStaleRetryPlaceholder
  ) {
    if (!streaming && fileActions) resolvePendingFileReferences(node, fileActions);
    return;
  }
  node._streamBlockCache = null;
  node._finalizedStreamKey = null;
  node._renderedSourceKey = null;
  const fallbackSource = streaming ? stabilizeStreamingMarkdown(text) : text;
  const html = markdown(fallbackSource, remoteImages, renderOptions).trim();
  if (node.markdownHtml === html && !hasStaleRetryPlaceholder) {
    if (staticSourceKey) node._renderedSourceKey = staticSourceKey;
    if (!streaming && fileActions) resolvePendingFileReferences(node, fileActions);
    return;
  }
  if (node.querySelector(MEDIA_PRESERVE_SELECTOR)) {
    const template = document.createElement("template");
    template.innerHTML = html;
    reconcileMediaPreserving(node, template.content, mediaVersion);
  } else node.innerHTML = html;
  node.markdownHtml = html;
  node._renderedSourceKey = staticSourceKey;
  bindMarkdownSubtree(node, mediaVersion, options, { fileActions, streaming });
}
function refreshMarkdownNode(node) {
  const source = node?.markdownSource;
  if (!source) return;
  node._streamBlockCache = null;
  node._finalizedStreamKey = null;
  node._renderedSourceKey = null;
  node.markdownHtml = null;
  setMarkdown(node, source.text, source.remoteImages, source.options);
}
function refreshMarkdownContainer(container) {
  if (!container?.querySelectorAll) return;
  for (const node of container.querySelectorAll(".markdown,.markdown-inline")) {
    refreshMarkdownNode(node);
  }
}
function refreshMarkdown() {
  setMarkdownRenderVersion(markdownRenderVersion + 1);
  const mainPane = getMainConversationPane();
  const mainState = readMainSessionState();
  const root = mainPane?.refs?.messages || $("#messages");
  const refreshMain = () => {
    if (root) refreshMarkdownContainer(root);
    for (const cached of mainState.renderedItems.values()) if (cached.node.isConnected) cached.markdownVersion = markdownRenderVersion;
  };
  const mainVisible = !!(root?.isConnected && root.clientHeight > 0);
  if (mainVisible) {
    // 冷启动异步加载 Markdown 渲染库就绪后，会将所有历史消息从较高的纯文本 + .markdown-deferred 占位一次性替换为紧凑正式排版；
    // 必须传 allowShrinkAbsorb: false 禁止把该一次性高度回缩吸收进 --messages-shrink-buffer，
    // 否则程序启动默认进入会话时底部会多出最高 160px 空白，直到切换会话清零缓冲才恢复。
    withStableMessageLayout(root, refreshMain, {
      follow: mainState.followMessages && !composerScroll?.collapsed,
      allowShrinkAbsorb: false,
      onScrollChange: (node, beforeTop, meta) => messagesWidthAnchor?.noteProgrammaticScroll?.(node, beforeTop, meta),
    });
    mainPane?.setHistoryScrollTop?.(root.scrollTop);
    // 异步 Markdown 渲染会替换正文节点；非贴底态重新采样宽度锚点，避免后续调宽仍引用已脱离文档的旧文本节点。
    if (!mainState.followMessages) messagesWidthAnchor?.scheduleRefresh();
    updateScrollControl();
    scheduleHistoryLoad();
  } else {
    refreshMain();
  }
  // 侧边与子智能体面板各自在自身 .messages 容器上执行 withStableMessageLayout，避免全局扫描破坏其贴底/锚点位置。
  notifySidePanesMarkdownRefresh(refreshMarkdownContainer);
  // 刷新非消息滚动区内的 Markdown 节点（含各面板 approvalArea 计划审批卡、文件预览、定时任务详情等），
  // 仅跳过已由主/侧面板各自 withStableMessageLayout 处理过的 .messages 滚动容器子树。
  for (const node of document.querySelectorAll(".markdown,.markdown-inline")) {
    if (root?.contains?.(node)) continue;
    const owner = conversationPaneFromNode(node);
    if (owner?.refs?.messages?.contains?.(node)) continue;
    refreshMarkdownNode(node);
  }
  scheduleMermaidBlocks();
}
// Markdown 渲染库就绪后重新渲染已显示的消息。
export function installMarkdownRefresh() {
  window.addEventListener("elves-markdown-ready", refreshMarkdown);
}
export function renderImageViewGroup(records, previous) {
  const groupRecords = Array.isArray(records) ? records : [records];
  const occurrences = new Map();
  const entries = groupRecords.flatMap(record =>
    (Array.isArray(record?.imagePaths) ? record.imagePaths : [record?.path])
      .filter(path => typeof path === "string" && path.trim())
      .map(path => {
        const sourceKey = JSON.stringify([record.id, path]),
          occurrence = occurrences.get(sourceKey) || 0;
        occurrences.set(sourceKey, occurrence + 1);
        return { key: JSON.stringify([sourceKey, occurrence]), path, asset: record.remoteImages?.find(image => image.source === path) };
      }),
  );
  const details = previous || element("details", "tool-item image-view-item");
  let state = details.imageViewState;
  if (!state) {
    const summary = element("summary", "image-view-summary");
    const visual = element("span"),
      label = element("strong");
    const body = element("div", "image-view-body");
    summary.append(visual, label, icon("chevron"));
    details.replaceChildren(summary, body);
    state = { visual, label, body, rows: new Map(), running: null };
    details.imageViewState = state;
    if (!previous) details.open = true;
  }
  const running = groupRecords.some(record => ["inProgress", "running"].includes(record?.status));
  const failed = groupRecords.some(record => record?.status === "failed");
  details.className = `tool-item image-view-item${running ? " running" : ""}${failed ? " failed" : ""}`;
  if (state.running !== running) {
    // 用户确认查看图像进行中同步采用微缩星轨彗星（sessionActive），保留 .image-view-icon 避免命中 .image-view-summary>.ui-icon 箭头旋转规则。
    state.visual.className = running ? "image-view-icon is-active" : "image-view-icon";
    state.visual.setAttribute("aria-hidden", "true");
    state.visual.innerHTML = running
      ? icon("sessionActive").innerHTML
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="2"/><path d="m21 15-5-5L5 20"/></svg>';
    state.running = running;
  }
  const title = running ? "正在查看图像" : failed ? "图像查看失败" : entries.length > 1 ? `已查看 ${entries.length} 张图像` : "已查看图像";
  if (state.label.textContent !== title) state.label.textContent = title;
  const rows = new Map();
  for (const { key, path, asset } of entries) {
    const row = state.rows.get(key) || element("div", "image-view-entry");
    const preview = messageImage(asset, "已检查的图片", undefined, row.firstElementChild);
    row.title = path;
    reconcileChildren(row, [preview || $(".image-view-placeholder", row) || element("span", "image-view-placeholder", "图片预览不可用")]);
    rows.set(key, row);
  }
  reconcileChildren(state.body, [...rows.values()]);
  state.rows = rows;
  return details;
}
export function renderImageViewItem(item, previous) {
  return renderImageViewGroup([item], previous);
}
