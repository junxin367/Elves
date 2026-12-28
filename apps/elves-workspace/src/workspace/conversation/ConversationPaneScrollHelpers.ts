import { showToast } from "@elves/ui";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { CopyImageResult, MediaPreviewTarget } from "../../engines/markdown";
import type { ScrollAnchorController } from "../../engines/virtual/scrollAnchor";
import { scrollTranscriptElementIntoView, writeTranscriptScrollTop } from "../../engines/virtual/transcriptScrollWriter";
import {
  type ActivityStepItem,
  type ComposerAttachmentRef,
  type ConversationPaneIdentity,
  type TopQuoteCard,
  type TranscriptItem,
  type TranscriptMediaAsset,
  type TranscriptWindowMode,
  USER_MSG_NAV_FLASH_MS,
  USER_MSG_NAV_MIN_GUTTER_PX,
  type UserMessageNavEntry,
  shouldSuppressReadReport,
} from "./conversationModel";
import type { VideoPreviewTarget } from "./conversationPaneTypes";
import { buildStagedVideoUrl, resolveAttachmentOriginalImageSrc, safeInlineSvgSource } from "./localInputsBridge";

// 按 6072e9be6 恢复（LP-0390）：计算 MediaLightbox allowSvg 标记，放行安全内联 SVG 与流程图
export function shouldAllowSvgInLightbox(src: string | undefined, isFlowchart = false): boolean {
  if (isFlowchart) return true;
  return Boolean(safeInlineSvgSource(src));
}

// 按 6072e9be6 恢复（LP-0524）：编辑区已暂存视频附件构造统一视频预览灯箱目标（Range 播放 + 封面）
export function buildAttachmentVideoPreviewTarget(attachment: ComposerAttachmentRef): VideoPreviewTarget | null {
  const src = buildStagedVideoUrl(attachment, false) || attachment.previewUrl || "";
  if (!src) return null;
  const poster = buildStagedVideoUrl(attachment, true) || attachment.posterUrl;
  return { src, poster, title: attachment.name || "视频预览" };
}

export function notifyCopyImageStatus(res: CopyImageResult) {
  showToast(res.message, { variant: res.ok ? "default" : "danger" });
}

/**
 * 按 6072e9be6 恢复（LP-0159 / LP-0587）：仅在正文消息区查找真实消息节点，严格排除挂载于同一宿主容器内的
 * UserMessageNavRail 刻度按钮（亦带 data-message-id），避免 turnsAround 返回空轮次 items:[] 时误命中刻度按钮吞掉缺失提示。
 */
export function findTranscriptMessageNode(host: HTMLElement | null, messageId: string, turnId?: string | null): HTMLElement | null {
  if (!host) return null;
  const escapeCss = (val: string) => (typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(val) : val.replace(/"/g, '\\"'));
  const scope: ParentNode =
    host.querySelector('[data-keepalive-active="true"] [role="log"]') ??
    host.querySelector('[role="log"]') ??
    host.querySelector('[data-keepalive-active="true"]') ??
    host;
  const isNavRailDescendant = (el: Element) => Boolean(el.closest('[data-role="user-message-nav-rail"]'));
  if (messageId) {
    const matches = scope.querySelectorAll(`[data-message-id="${escapeCss(messageId)}"]`);
    for (const el of matches) {
      if (el instanceof HTMLElement && !isNavRailDescendant(el)) return el;
    }
  }
  if (turnId) {
    const escapedTurn = escapeCss(turnId);
    const turnMatches = scope.querySelectorAll(`[data-turn-id="${escapedTurn}"][data-message-id], [data-turn-id="${escapedTurn}"] [data-message-id]`);
    for (const el of turnMatches) {
      if (el instanceof HTMLElement && !isNavRailDescendant(el)) return el;
    }
  }
  return null;
}

/** 按 6072e9be6 恢复（LP-0552）：旧位置 assets/harness/features/conversation/conversation-pane.js:1374-1378，区分会话记录同步中与普通加载失败标题。 */
export function resolveHistoryErrorTitle(errorCode?: string | null): string {
  const normalized = typeof errorCode === "string" ? errorCode.trim() : "";
  if (normalized === "sessionStoreSyncing" || normalized === "session_store_syncing") {
    return "会话记录同步中";
  }
  return "最新消息加载失败";
}

export interface MissingThreadState {
  readonly missing: boolean;
  readonly checking: boolean;
  readonly reason: string;
}

/**
 * 按 6072e9be6 恢复（LP-0552）：旧位置 assets/harness/features/conversation/conversation-pane.js:1340-1368
 * 侧边/子智能体记录缺失“重新检查”完整保护状态机：
 * 离线不擦除缺失保护并提示离线文案；检查中保持 missing=true + checking=true；失败保留缺失保护并展示失败提示。
 */
export async function executeMissingThreadRecheck(params: {
  readonly checking: boolean;
  readonly paneOnline: boolean;
  readonly currentReason?: string;
  readonly reloadThread: () => Promise<unknown>;
  readonly onStateChange: (next: MissingThreadState) => void;
}): Promise<boolean> {
  if (params.checking) return false;
  if (!params.paneOnline) {
    params.onStateChange({
      missing: true,
      checking: false,
      reason: "当前已离线，请待连接恢复后再重新检查。",
    });
    return false;
  }
  // 借助正交状态模型：检查开始仅推进 checking=true，availability 天然保持 missing=true，绝不擦除缺失保护。（LP-0552 按 6072e9be6 恢复）
  params.onStateChange({
    missing: true,
    checking: true,
    reason: params.currentReason ?? "",
  });
  try {
    await params.reloadThread();
    params.onStateChange({ missing: false, checking: false, reason: "" });
    return true;
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message.trim() : "";
    params.onStateChange({
      missing: true,
      checking: false,
      reason: rawMsg || "重新检查会话失败，请稍后重试。",
    });
    return false;
  }
}

/**
 * 按 6072e9be6 恢复（LP-0552）：旧位置 assets/harness/features/conversation/conversation-pane.js:924-938
 * 供导航栏拖扫（Scrub）命中本地已加载但 DOM 已被虚拟卸载的轮次时同步估算偏移，严禁触发远程补载。
 */
export function estimateVirtualTurnScrollTop(items: readonly TranscriptItem[], targetTurnId: string, scrollHeight: number, clientHeight = 0): number {
  if (!targetTurnId || items.length === 0) return -1;
  const targetIndex = items.findIndex(item => item.turnId === targetTurnId);
  if (targetIndex < 0) return -1;
  const maxScroll = Math.max(0, scrollHeight - Math.max(0, clientHeight));
  const ratio = items.length <= 1 ? 0 : targetIndex / (items.length - 1);
  return Math.max(0, Math.round(ratio * maxScroll) - 24);
}

/** 按 6072e9be6 恢复（LP-0552）：拖扫命中本地已加载轮次时即时估算偏移滚动并解除自动贴底，未加载轮次返回 false 不触发远程补载。 */
export function scrollTranscriptToVirtualTurn(params: {
  readonly turnId: string;
  readonly items: readonly TranscriptItem[];
  readonly scroller:
    | {
        scrollTop: number;
        readonly scrollHeight: number;
        readonly clientHeight: number;
        readonly getBoundingClientRect?: () => { readonly top: number; readonly height?: number };
      }
    | null
    | undefined;
  readonly controller?: ScrollAnchorController | null;
  readonly findRenderedTurnNode?: (turnId: string) => { readonly getBoundingClientRect?: () => { readonly top: number; readonly height: number } } | null;
  readonly onDetachAutoFollow?: () => void;
  readonly onBeginProgrammaticNav?: () => void;
}): boolean {
  const { turnId, items, scroller, controller, findRenderedTurnNode, onDetachAutoFollow, onBeginProgrammaticNav } = params;
  if (!turnId || !scroller) return false;
  const hasLocalTurn = items.some(item => item.turnId === turnId);
  if (!hasLocalTurn) return false;
  onDetachAutoFollow?.();
  onBeginProgrammaticNav?.();
  const renderedNode = findRenderedTurnNode?.(turnId) ?? null;
  if (renderedNode) {
    scrollTranscriptElementIntoView(scroller, renderedNode, { block: "start", controller, source: "nav-scrub" });
    return true;
  }
  const targetTop = estimateVirtualTurnScrollTop(items, turnId, scroller.scrollHeight, scroller.clientHeight);
  if (targetTop < 0) {
    controller?.clearProgrammaticNavigation();
    return false;
  }
  writeTranscriptScrollTop(scroller, targetTop, { controller, force: true, recordLandingWhenUnchanged: true, source: "nav-scrub" });
  controller?.clearProgrammaticNavigation();
  return true;
}

export interface ImageViewEntry {
  readonly id: string;
  readonly url: string;
  readonly alt: string;
  readonly pathLabel: string;
}

// 按 6072e9be6 恢复（LP-0624）：旧位置 assets/harness/features/messages/media.js:1079-1133
// 按每条 imagePaths / source 路径配对 remoteImages，有图默认 alt="已检查的图片"，无图保留路径并渲染「图片预览不可用」占位。
export function collectImageViewEntries(steps: readonly ActivityStepItem[]): readonly ImageViewEntry[] {
  const out: ImageViewEntry[] = [];
  for (const step of steps) {
    const remoteList = Array.isArray(step.remoteImages) ? step.remoteImages : [];
    const rawPaths = Array.isArray(step.imagePaths) && step.imagePaths.length > 0 ? step.imagePaths : step.source ? [step.source] : [];
    const validPaths = rawPaths.filter(p => typeof p === "string" && p.trim().length > 0);
    if (validPaths.length > 0) {
      const matchedIndexes = new Set<number>();
      validPaths.forEach((pathItem, idx) => {
        const matchIdx = remoteList.findIndex(raw => String((raw as Record<string, unknown>).source || "").trim() === pathItem);
        const rec = matchIdx >= 0 ? (remoteList[matchIdx] as Record<string, unknown>) : null;
        if (matchIdx >= 0) matchedIndexes.add(matchIdx);
        const url = rec ? String(rec.url || rec.dataUrl || rec.src || "").trim() : "";
        out.push({ id: `${step.id}-p-${idx}`, url, alt: "已检查的图片", pathLabel: pathItem });
      });
      remoteList.forEach((raw, idx) => {
        if (matchedIndexes.has(idx)) return;
        const rec = raw as Record<string, unknown>;
        const url = String(rec.url || rec.dataUrl || rec.src || "").trim();
        const pathLabel = String(rec.source || rec.name || step.title || "").trim();
        out.push({ id: `${step.id}-r-${idx}`, url, alt: "已检查的图片", pathLabel });
      });
      continue;
    }
    if (remoteList.length > 0) {
      remoteList.forEach((raw, idx) => {
        const rec = raw as Record<string, unknown>;
        const url = String(rec.url || rec.dataUrl || rec.src || "").trim();
        const pathLabel = String(rec.source || rec.name || step.title || "").trim();
        out.push({ id: `${step.id}-r-${idx}`, url, alt: "已检查的图片", pathLabel });
      });
      continue;
    }
    if (step.imageUrl) {
      out.push({ id: `${step.id}-u`, url: step.imageUrl, alt: "已检查的图片", pathLabel: step.source || step.title || "" });
    }
  }
  return out;
}

/**
 * 用户要求（OPT-035 缺陷 1 修复）：
 * 目标消息因虚拟列表处于屏外未挂载 DOM 时，依次按 messageId 与 turnId 驱动虚拟列表滚动挂载；
 * 两者均未命中时返回 false（目标不在当前 visibleItems 中），绝不误跳相邻消息。
 */
export function tryScrollVirtualTarget(scrollToItem: ((targetId: string) => boolean) | null | undefined, messageId: string, turnId?: string | null): boolean {
  if (typeof scrollToItem !== "function") return false;
  if (messageId && scrollToItem(messageId)) return true;
  if (turnId && turnId !== messageId && scrollToItem(turnId)) return true;
  return false;
}

function useConversationMediaLightboxes({
  threadId,
  bindingEpoch,
  onOpenVideo,
}: {
  readonly threadId: string | null;
  readonly bindingEpoch: number;
  readonly onOpenVideo?: (target: VideoPreviewTarget) => void;
}) {
  const [lightboxState, setLightboxState] = useState<{
    open: boolean;
    src: string;
    alt: string;
    items: readonly TranscriptMediaAsset[];
    activeIndex: number;
    isFlowchart: boolean;
    allowSvg: boolean;
  }>({
    open: false,
    src: "",
    alt: "",
    items: [],
    activeIndex: 0,
    isFlowchart: false,
    allowSvg: false,
  });
  const [videoLightboxState, setVideoLightboxState] = useState<{
    open: boolean;
    src: string;
    poster?: string;
    title: string;
  }>({
    open: false,
    src: "",
    poster: undefined,
    title: "",
  });

  // 用户要求（I-07 / V-02）：切换会话 threadId 或 bindingEpoch 时自动关闭当前打开的图片/视频灯箱，避免跨会话残留预览
  useEffect(() => {
    setLightboxState(prev => (prev.open ? { ...prev, open: false } : prev));
    setVideoLightboxState(prev => (prev.open ? { ...prev, open: false } : prev));
  }, [threadId, bindingEpoch]);

  const handleOpenMediaImage = useCallback((asset: TranscriptMediaAsset, allMedia: readonly TranscriptMediaAsset[]) => {
    const images = allMedia.filter(entry => entry.kind === "image" && Boolean(entry.url));
    const idx = Math.max(
      0,
      images.findIndex(entry => entry.id === asset.id),
    );
    setLightboxState({
      open: true,
      src: asset.url,
      alt: asset.alt || "预览图片",
      items: images,
      activeIndex: idx,
      isFlowchart: false,
      allowSvg: shouldAllowSvgInLightbox(asset.url, false),
    });
  }, []);

  const handlePreviewMarkdownMedia = useCallback((target: MediaPreviewTarget) => {
    if (!target.src) return;
    const item: TranscriptMediaAsset = { id: target.src, kind: "image", url: target.src, alt: target.alt || "预览图片" };
    const isFlowchart = target.kind === "mermaid";
    setLightboxState({
      open: true,
      src: target.src,
      alt: target.alt || "预览图片",
      items: [item],
      activeIndex: 0,
      isFlowchart,
      allowSvg: shouldAllowSvgInLightbox(target.src, isFlowchart),
    });
  }, []);

  // 用户要求（2026-12-22）：点击输入框图片放大预览与缩略图、右键复制复用同一原图解析真源 resolveAttachmentOriginalImageSrc，
  // 确保队列/定时取回缺少 previewUrl 的 staged-image 可正常放大查看，且剥离 /thumbnail 后缀显示完整原图。
  const handlePreviewAttachmentImage = useCallback((attachment: ComposerAttachmentRef) => {
    const src = resolveAttachmentOriginalImageSrc(attachment);
    if (!src) return;
    const item: TranscriptMediaAsset = { id: attachment.id, kind: "image", url: src, alt: attachment.name };
    setLightboxState({
      open: true,
      src,
      alt: attachment.name,
      items: [item],
      activeIndex: 0,
      isFlowchart: false,
      allowSvg: shouldAllowSvgInLightbox(src, false),
    });
  }, []);

  const handlePreviewVideo = useCallback(
    (target: VideoPreviewTarget) => {
      if (!target.src) return;
      if (onOpenVideo) {
        onOpenVideo(target);
        return;
      }
      setVideoLightboxState({
        open: true,
        src: target.src,
        poster: target.poster,
        title: target.title || "视频预览",
      });
    },
    [onOpenVideo],
  );

  const handleOpenMediaVideo = useCallback(
    (asset: TranscriptMediaAsset) => {
      if (!asset.url) return;
      handlePreviewVideo({
        src: asset.url,
        poster: asset.posterUrl,
        title: asset.name || asset.alt || "视频附件",
      });
    },
    [handlePreviewVideo],
  );

  const handlePreviewAttachmentVideo = useCallback(
    (attachment: ComposerAttachmentRef) => {
      const target = buildAttachmentVideoPreviewTarget(attachment);
      if (target) handlePreviewVideo(target);
    },
    [handlePreviewVideo],
  );

  const closeVideoLightbox = useCallback(() => {
    setVideoLightboxState(prev => (prev.open ? { ...prev, open: false } : prev));
  }, []);

  return {
    lightboxState,
    setLightboxState,
    videoLightboxState,
    closeVideoLightbox,
    handleOpenMediaImage,
    handlePreviewMarkdownMedia,
    handlePreviewAttachmentImage,
    handlePreviewAttachmentVideo,
    handlePreviewVideo,
    handleOpenMediaVideo,
  };
}

export function useConversationPaneInteractions({
  transcriptHostRef,
  scrollToItemRef,
  scrollAnchorRef,
  threadId,
  bindingEpoch,
  onJumpToMessage,
  onJumpToQuoteSource,
  onOpenVideo,
}: {
  readonly transcriptHostRef: RefObject<HTMLDivElement | null>;
  readonly scrollToItemRef?: RefObject<((targetId: string) => boolean) | null>;
  readonly scrollAnchorRef?: RefObject<ScrollAnchorController | null>;
  readonly threadId: string | null;
  readonly bindingEpoch: number;
  readonly onJumpToMessage?: (messageId: string, entry?: UserMessageNavEntry) => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onOpenVideo?: (target: VideoPreviewTarget) => void;
}) {
  const [leftGutterPx, setLeftGutterPx] = useState(0);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const mediaLightboxes = useConversationMediaLightboxes({ threadId, bindingEpoch, onOpenVideo });

  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRemoteJumpRef = useRef<{
    readonly messageId: string;
    readonly entry?: UserMessageNavEntry;
    readonly itemsAtRequest: readonly TranscriptItem[] | null;
  } | null>(null);
  const latestVisibleItemsRef = useRef<readonly TranscriptItem[] | null>(null);

  const clearPendingVirtualJump = useCallback(() => {
    pendingRemoteJumpRef.current = null;
  }, []);

  useEffect(() => {
    clearPendingVirtualJump();
  }, [clearPendingVirtualJump, threadId, bindingEpoch]);

  useEffect(() => {
    const host = transcriptHostRef.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    const updateGutter = () => {
      const width = host.clientWidth;
      const next = Math.max(0, (width - Math.min(width, 950)) / 2);
      // 左侧留白宽度仅用于判断是否达到用户消息导航条显示门槛（USER_MSG_NAV_MIN_GUTTER_PX），只在跨过门槛时更新状态，避免推栏动画期间每帧触发整栏重算
      setLeftGutterPx(prev => (prev >= USER_MSG_NAV_MIN_GUTTER_PX === next >= USER_MSG_NAV_MIN_GUTTER_PX ? prev : next));
    };
    updateGutter();
    const observer = new ResizeObserver(updateGutter);
    observer.observe(host);
    return () => observer.disconnect();
  }, [transcriptHostRef]);

  useEffect(
    () => () => {
      clearPendingVirtualJump();
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    },
    [clearPendingVirtualJump],
  );

  const focusMountedMessageNode = useCallback(
    (targetEl: HTMLElement, messageId: string, _behavior: ScrollBehavior, reducedMotion: boolean, shouldScroll = true) => {
      if (!reducedMotion) {
        const resolvedId = targetEl.getAttribute("data-message-id") || messageId;
        setHighlightedMessageId(resolvedId);
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = setTimeout(() => {
          setHighlightedMessageId(prev => (prev === resolvedId ? null : prev));
        }, USER_MSG_NAV_FLASH_MS);
      }
      if (shouldScroll) {
        // 阶段 3 第 4 条（Carbon #2 / #4 验收修复）：经唯一写入函数居中定位并记录实际落点，同步清理 programmaticNavActive。
        const host = transcriptHostRef.current;
        const scroller =
          host?.querySelector<HTMLElement>('[data-keepalive-active="true"] [role="log"]') ??
          host?.querySelector<HTMLElement>('[role="log"]') ??
          targetEl.closest<HTMLElement>('[role="log"]');
        scrollTranscriptElementIntoView(scroller, targetEl, {
          block: "center",
          controller: scrollAnchorRef?.current ?? null,
          source: "message-nav",
        });
      }
    },
    [scrollAnchorRef, transcriptHostRef],
  );

  const handleVirtualScrollTargetMounted = useCallback(
    (itemId: string, element: HTMLElement) => {
      const reducedMotion =
        typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      // 虚拟列表已在 ResizeObserver（W1）或 useLayoutEffect 内完成同步居中对齐，此处仅触发 1400ms 高亮脉冲，不二次调用 scrollIntoView。
      focusMountedMessageNode(element, itemId, "auto", reducedMotion, false);
    },
    [focusMountedMessageNode],
  );

  const executeJumpToMessage = useCallback(
    (messageId: string, entry?: UserMessageNavEntry, fromPendingFlush = false): boolean => {
      if (!fromPendingFlush) {
        clearPendingVirtualJump();
      }
      // 按 6072e9be6 恢复（LP-0159）：prefers-reduced-motion 或远端补载后的首次即时定位禁用 smooth 平滑滚动。
      const reducedMotion =
        typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const isRemoteImmediate = (entry as { readonly loaded?: boolean } | undefined)?.loaded === false;
      const behavior: ScrollBehavior = reducedMotion || isRemoteImmediate ? "auto" : "smooth";

      const targetEl = findTranscriptMessageNode(transcriptHostRef.current, messageId, entry?.turnId);
      if (targetEl) {
        // 即时定位（远端 turnsAround 返回或 prefers-reduced-motion）优先走 VirtualizedTranscript.scrollToItem，
        // 统一经 syncBaseline(targetRowId) 锁定目标行锚点并清理 TanStack 残余 scrollState，
        // 防止目标上方刚挂载的 overscan 行在后续测量变高时将已居中目标顶离视口（实测曾偏移 20~3950px）。
        if (behavior === "auto" && tryScrollVirtualTarget(scrollToItemRef?.current, messageId, entry?.turnId)) {
          onJumpToMessage?.(messageId, entry);
          return true;
        }
        if (fromPendingFlush) {
          scrollAnchorRef?.current?.beginProgrammaticNavigation?.({ smooth: false });
        }
        focusMountedMessageNode(targetEl, messageId, behavior, reducedMotion);
        onJumpToMessage?.(messageId, entry);
        return true;
      }

      // 用户要求（OPT-035 缺陷 1 修复）：目标消息处于屏外被虚拟列表卸载时，交由 VirtualizedTranscript 的 scrollToItem
      // 在 ResizeObserver（W1）与 useLayoutEffect 内同步收敛居中并回调高亮，避免固定 setTimeout 盲等重试及被旧阅读锚点拉回。
      const scrolled = tryScrollVirtualTarget(scrollToItemRef?.current, messageId, entry?.turnId);
      if (scrolled) {
        onJumpToMessage?.(messageId, entry);
        return true;
      }

      // 远端 turnsAround 刚写回 store 时 React 可能尚未提交新 visibleItems：登记一次待定位意图等待新窗口 commit；
      // 若下一次新窗口提交后仍未命中，则静默中止并返回 false，绝不误跳相邻消息。
      if (!fromPendingFlush && isRemoteImmediate) {
        pendingRemoteJumpRef.current = {
          messageId,
          entry,
          itemsAtRequest: latestVisibleItemsRef.current,
        };
        return false;
      }

      scrollAnchorRef?.current?.clearProgrammaticNavigation();
      onJumpToMessage?.(messageId, entry);
      return false;
    },
    [clearPendingVirtualJump, focusMountedMessageNode, onJumpToMessage, scrollAnchorRef, scrollToItemRef, transcriptHostRef],
  );

  const handleJumpToMessage = useCallback(
    (messageId: string, entry?: UserMessageNavEntry): boolean => executeJumpToMessage(messageId, entry, false),
    [executeJumpToMessage],
  );

  const flushPendingRemoteJump = useCallback(
    (visibleItems: readonly TranscriptItem[]) => {
      latestVisibleItemsRef.current = visibleItems;
      const pending = pendingRemoteJumpRef.current;
      if (!pending) return;
      if (visibleItems === pending.itemsAtRequest) return;
      pendingRemoteJumpRef.current = null;
      executeJumpToMessage(pending.messageId, pending.entry, true);
    },
    [executeJumpToMessage],
  );

  const handleJumpToQuoteSource = useCallback(
    (quote: TopQuoteCard) => {
      if (quote.sourceMessageId) handleJumpToMessage(quote.sourceMessageId);
      onJumpToQuoteSource?.(quote);
    },
    [handleJumpToMessage, onJumpToQuoteSource],
  );

  return {
    leftGutterPx,
    highlightedMessageId,
    ...mediaLightboxes,
    handleJumpToMessage,
    handleVirtualScrollTargetMounted,
    flushPendingRemoteJump,
    handleJumpToQuoteSource,
  };
}

// 按 6072e9be6 恢复（LP-0554 / LP-0638）：旧位置 assets/harness/features/conversation/conversation-pane.js:1757-1764 & features/messages/user-content.js:374
// 到达底部已读上报守卫：仅 capabilities.readReceipts && !DETACHED && !readOnly && !isActiveThread && autoFollow !== false 时上报已读。
export function canTriggerPaneReachedBottomRead(input: {
  readonly pane: ConversationPaneIdentity & { readonly capabilities: ConversationPaneIdentity["capabilities"] & { readonly readReceipts?: boolean } };
  readonly windowMode: TranscriptWindowMode;
  readonly isRunning?: boolean;
  readonly isActiveThread?: boolean;
  readonly autoFollow?: boolean;
  readonly visible?: boolean;
}): boolean {
  if (input.windowMode === "detached") return false;
  if (input.visible === false) return false;
  if (input.autoFollow === false) return false;
  if (!input.pane.threadId) return false;
  const readReceipts = typeof input.pane.capabilities.readReceipts === "boolean" ? input.pane.capabilities.readReceipts : input.pane.paneKind !== "subagent";
  if (!readReceipts) return false;
  if (shouldSuppressReadReport({ windowMode: input.windowMode, isReadOnly: input.pane.capabilities.readOnly, autoFollow: input.autoFollow })) return false;
  if (input.isRunning === true || input.isActiveThread === true) return false;
  return true;
}
