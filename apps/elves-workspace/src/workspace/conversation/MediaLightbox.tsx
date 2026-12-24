// 会话区媒体灯箱薄包装与用户消息附件媒体条（底座 B + I-01~I-05 + V-02）：
// - MediaLightbox 直接委托 SharedImageLightbox（透明 #000b 无白框/无棋盘格/无底栏胶囊/无下载钮/完整缩放与右键复制）；
// - VideoLightbox 直接委托 SharedVideoLightbox（透明 #000b 无原生 controls、等宽自绘 3 控件栏、延迟取流与方案 A/C）；
// - MessageMediaStrip 彻底禁止正文内联 <video>，按 V-02 还原 150px/120px bg-side/text-fg 防撑宽卡片，
//   按 v0.1.3 基线还原（UIP-0153、UIP-0154、UIP-0155）保持单行横向滚动（flex-nowrap / justify-start / overflow-x-auto / overflow-y-hidden）+ 加载占位态 + 图片右键「复制图片」。

import { Icon, cn } from "@elves/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type FocusableElementLike,
  type ImageWithRecovery,
  buildImageRecoveryCandidates,
  formatVideoPreviewAriaLabel,
  loadVideoPoster,
} from "../../engines/markdown/mediaActions";
import { SharedImageLightbox, SharedVideoLightbox, useImageContextMenu } from "../media";
import { deriveMediaFileName } from "../workspaceViewProjectors";
import type { TranscriptMediaAsset } from "./conversationCoreModel";
import { lookupSentMediaPreview, rememberDecodedAttachmentPreview } from "./sentMediaPreviewCache";

const IMAGE_LOADING_LABEL_DELAY_MS = 160;
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function resolveImageAssetAlt(asset: TranscriptMediaAsset | null | undefined): string | undefined {
  if (!asset) return undefined;
  const explicit = asset.alt?.trim() || asset.name?.trim();
  if (explicit && explicit !== "图片附件") return explicit;
  return deriveMediaFileName(asset.source) || explicit || undefined;
}

export interface MediaLightboxProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly src: string;
  readonly alt?: string;
  readonly items?: readonly TranscriptMediaAsset[];
  readonly activeIndex?: number;
  readonly onActiveIndexChange?: (nextIndex: number) => void;
  // 按 6072e9be6 恢复（LP-0753 / C1b-0067）：旧位置 assets/harness/markdown-renderer.js:1292
  // 收敛为单字段 isDiagram 标识流程图/Mermaid，同时透传 returnFocusTo 保证关闭后归还触发器焦点。
  readonly isDiagram?: boolean;
  readonly allowSvg?: boolean;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly returnFocusTo?: FocusableElementLike | null;
}

/**
 * 会话区图片/流程图全屏灯箱（薄包装 SharedImageLightbox）：
 * - 用户确认（conversation.css:856）：PC/手机资源预览框内外共用一层 #000b 遮罩，不铺灰底、不重复叠加，
 *   关闭按钮叠加在预览区域右上角，无底部工具栏与下载按钮；
 * - 用户要求（conversation.css:964）：flowchart / Mermaid 渲染图片点击放大与图片共用同一个透明缩放灯箱，
 *   并在打开瞬间固化当前主题 var(--bg) 底色且零 padding。
 */
export function MediaLightbox({
  open,
  onOpenChange,
  src,
  alt,
  items,
  activeIndex = 0,
  onActiveIndexChange,
  isDiagram = false,
  allowSvg = false,
  isDesktopClient = false,
  isAndroidContainer = false,
  returnFocusTo = null,
}: MediaLightboxProps) {
  const imageItems = (items ?? []).filter(item => item.kind === "image" && Boolean(item.url));
  const currentItem = imageItems[activeIndex] ?? null;
  const effectiveSrc = currentItem?.url || src;
  // 按 v0.1.3 基线还原（UIP-0156、UIP-0294）：灯箱优先透传提取到的文件名，避免退化为硬编码「图片附件」或覆盖下层基线兜底
  const effectiveAlt = resolveImageAssetAlt(currentItem) || alt;

  return (
    <SharedImageLightbox
      open={open}
      onOpenChange={onOpenChange}
      src={effectiveSrc}
      alt={effectiveAlt}
      isDiagram={isDiagram}
      allowSvg={allowSvg || isDiagram}
      canPrev={imageItems.length > 1 && activeIndex > 0}
      canNext={imageItems.length > 1 && activeIndex < imageItems.length - 1}
      onPrev={() => {
        if (activeIndex > 0) onActiveIndexChange?.(activeIndex - 1);
      }}
      onNext={() => {
        if (activeIndex < imageItems.length - 1) onActiveIndexChange?.(activeIndex + 1);
      }}
      isDesktopClient={isDesktopClient}
      isAndroidContainer={isAndroidContainer}
      returnFocusTo={returnFocusTo}
    />
  );
}

export interface VideoLightboxProps {
  readonly open: boolean;
  readonly src: string;
  readonly poster?: string;
  readonly title?: string;
  readonly candidates?: readonly string[];
  readonly autoplay?: boolean;
  readonly initialTime?: number;
  readonly onClose: (lastTime?: number) => void;
}

/**
 * 会话区与消息附件复用的全屏视频灯箱（薄包装 SharedVideoLightbox）。
 */
export function VideoLightbox({ open, src, poster, title, candidates, autoplay = false, initialTime = 0, onClose }: VideoLightboxProps) {
  return (
    <SharedVideoLightbox
      open={open}
      src={src}
      poster={poster}
      title={title}
      candidates={candidates}
      autoplay={autoplay}
      initialTime={initialTime}
      onClose={onClose}
    />
  );
}

export type MediaRetryResult = TranscriptMediaAsset | { readonly url?: string; readonly mime?: string } | boolean | null | undefined;

export interface MessageMediaStripProps {
  readonly media: readonly TranscriptMediaAsset[];
  readonly threadId?: string | null;
  readonly clientMessageId?: string | null;
  readonly onOpenImage?: (asset: TranscriptMediaAsset, allMedia: readonly TranscriptMediaAsset[]) => void;
  readonly onOpenVideo?: (asset: TranscriptMediaAsset) => void;
  readonly onRetryMedia?: (asset: TranscriptMediaAsset) => void | MediaRetryResult | Promise<MediaRetryResult>;
  /** 绑定当前会话/选择代次/设备授权标识，图片重读在途发生变化时丢弃迟到结果（LP-0266 按 6072e9be6 恢复） */
  readonly retryOwnerKey?: string;
  /** 服务端历史刷新推进的媒体版本号，大于失败占位版本时自动清除旧失败态重载（LP-0622 按 6072e9be6 恢复） */
  readonly mediaReadVersion?: number;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly className?: string;
}

const MAX_IMAGE_REFRESH_HISTORY_PAGES = 12;
let messageImageReadSequence = 0;

/**
 * 按 6072e9be6 恢复（LP-0622）：旧位置 assets/harness/features/messages/media.js:222-228。
 * 识别远程图片（/api/images/）、本机暂存图（/api/input-files/）与旧版 Windows 桌面暂存路径（/api/desktop/input-files/）。
 */
export function isSupportedMessageImageSource(url: string | null | undefined): boolean {
  if (typeof url !== "string" || !url) return false;
  return /^\/api\/(?:images|input-files|desktop\/input-files)\//u.test(url);
}

/**
 * 内联图片在服务重启后经内容哈希重新注册仍保留同一 URL；
 * 只有服务端完成更新一轮历史读取（mediaVersion 推进）时，才放弃旧的“重试图片”失败占位并重新加载，
 * 避免流式重绘反复触发 404，也避免缓存先 404 后永远卡死在失败按钮。（LP-0622 按 6072e9be6 恢复）
 */
export function shouldAutoResetFailedImageOnMediaVersion(currentMediaReadVersion: number, failedAtVersion: number): boolean {
  return Number.isFinite(currentMediaReadVersion) && currentMediaReadVersion > (Number.isFinite(failedAtVersion) ? failedAtVersion : 0);
}

export interface TurnImageRefreshOwner {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly source: string;
}

export interface TurnImageHistoryPageResult {
  readonly scope?: string;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly items?: ReadonlyArray<{
    readonly id?: string;
    readonly remoteImages?: ReadonlyArray<{ readonly source?: string; readonly url?: string; readonly mime?: string }>;
  }>;
  readonly hasMore?: boolean;
  readonly nextCursor?: string | null;
}

export interface TurnImageRefreshOutcome {
  readonly asset: { readonly source?: string; readonly url?: string; readonly mime?: string } | null;
  readonly mediaReadVersion: number;
  readonly pagesRead: number;
}

/**
 * 按 6072e9be6 恢复（LP-0622）：旧位置 assets/harness/features/messages/media.js:54-143。
 * 用户要求重试旧图片时重读所属真实轮次；最多 12 页，避免服务忽略游标或异常分页拖住页面。（LP-0622 按 6072e9be6 恢复）
 * 仅校验 scope/threadId/turnId 并提取同消息同 source 的最新 remoteImages 映射，绝不整会话暴力重载。
 */
export async function refreshMessageImageAssetByTurn(params: {
  readonly owner: TurnImageRefreshOwner;
  readonly turn?: { readonly status?: string; readonly startedAt?: number | null; readonly completedAt?: number | null } | null;
  readonly isOwnerCurrent: () => boolean;
  readonly requestHistory: (payload: {
    readonly threadId: string;
    readonly turnId: string;
    readonly itemCursor: string | null;
    readonly turnStatus?: string;
    readonly turnStartedAt?: number | null;
    readonly turnCompletedAt?: number | null;
  }) => Promise<TurnImageHistoryPageResult | null | undefined>;
}): Promise<TurnImageRefreshOutcome | null> {
  const { owner, turn, isOwnerCurrent, requestHistory } = params;
  if (!owner.threadId || !owner.turnId || !isOwnerCurrent()) return null;
  const mediaReadVersion = (messageImageReadSequence += 1);
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let pagesRead = 0;
  let matchedAsset: { readonly source?: string; readonly url?: string; readonly mime?: string } | null = null;

  for (let page = 0; page < MAX_IMAGE_REFRESH_HISTORY_PAGES && isOwnerCurrent(); page += 1) {
    const result = await requestHistory({
      threadId: owner.threadId,
      turnId: owner.turnId,
      itemCursor: cursor,
      turnStatus: turn?.status,
      turnStartedAt: turn?.startedAt ?? null,
      turnCompletedAt: turn?.completedAt ?? null,
    });
    pagesRead += 1;
    if (!isOwnerCurrent()) return null;
    if (result?.scope !== "items" || result.threadId !== owner.threadId || result.turnId !== owner.turnId) {
      throw new Error("图片历史返回内容与当前轮次不一致");
    }
    for (const item of result.items ?? []) {
      if (item?.id !== owner.itemId) continue;
      const found = (item.remoteImages ?? []).find(entry => entry && (entry.source === owner.source || entry.url === owner.source));
      if (found) {
        matchedAsset = found;
        break;
      }
    }
    if (matchedAsset) break;
    const nextCursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : null;
    if (!result.hasMore || !nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return { asset: matchedAsset, mediaReadVersion, pagesRead };
}

export interface GuardedImageRetryOutcome {
  readonly status: "skipped" | "recovered" | "discarded" | "not_recovered" | "failed";
  readonly refreshed?: { readonly url?: string; readonly mime?: string } | null;
  readonly error?: unknown;
}

// 按 6072e9be6 恢复（LP-0266）：旧位置 assets/harness/features/messages/media.js:188-205
// 点击失败图片重试占位期间保持占位并置 disabled/aria-busy；若重读在途切换会话、重新进入或变更授权，彻底丢弃迟到结果。
export async function executeGuardedImageRetry(params: {
  readonly asset: TranscriptMediaAsset;
  readonly readOwnerKey: () => string;
  readonly isMounted: () => boolean;
  readonly isRetrying: () => boolean;
  readonly setRetrying: (retrying: boolean) => void;
  readonly onRetryMedia?: (asset: TranscriptMediaAsset) => void | MediaRetryResult | Promise<MediaRetryResult>;
  readonly onRecovered: (refreshed?: { readonly url?: string; readonly mime?: string } | null) => void;
  readonly onErrorTitle: (title: string) => void;
}): Promise<GuardedImageRetryOutcome> {
  if (!params.isMounted() || params.isRetrying()) {
    return { status: "skipped" };
  }
  const capturedOwnerKey = params.readOwnerKey();
  const isOwnerCurrent = () => params.isMounted() && params.readOwnerKey() === capturedOwnerKey;

  if (!params.onRetryMedia) {
    params.onRecovered(null);
    return { status: "recovered", refreshed: null };
  }

  params.setRetrying(true);
  try {
    const raw = params.onRetryMedia(params.asset);
    const isThenable = Boolean(raw && typeof (raw as PromiseLike<MediaRetryResult>).then === "function");
    if (!isThenable) {
      if (!isOwnerCurrent()) return { status: "discarded" };
      if (raw === false || raw === null) return { status: "not_recovered" };
      const refreshed = raw && typeof raw === "object" ? (raw as { readonly url?: string; readonly mime?: string }) : null;
      params.onRecovered(refreshed);
      return { status: "recovered", refreshed };
    }
    const resolved = await (raw as PromiseLike<MediaRetryResult>);
    if (!isOwnerCurrent()) {
      return { status: "discarded" };
    }
    if (!resolved) {
      return { status: "not_recovered" };
    }
    const refreshed = typeof resolved === "object" ? (resolved as { readonly url?: string; readonly mime?: string }) : null;
    params.onRecovered(refreshed);
    return { status: "recovered", refreshed };
  } catch (error) {
    if (isOwnerCurrent()) {
      const errMsg = error instanceof Error && error.message ? error.message : String(error || "请稍后重试");
      params.onErrorTitle(`图片暂未恢复：${errMsg}，点击重试`);
    }
    return { status: "failed", error };
  } finally {
    if (isOwnerCurrent()) {
      params.setRetrying(false);
    }
  }
}

function MessageVideoCard({ asset, onOpen }: { readonly asset: TranscriptMediaAsset; readonly onOpen: (asset: TranscriptMediaAsset) => void }) {
  const [posterFailed, setPosterFailed] = useState(false);
  const posterImgRef = useRef<HTMLImageElement | null>(null);
  const title = asset.alt || asset.name || "视频附件";
  const posterUrl = asset.posterUrl || "";
  const showPoster = Boolean(posterUrl) && !posterFailed;

  // 按 6072e9be6 恢复（LP-0387）：旧位置 assets/harness/attachments.js:61-97
  // 视频封面经 loadVideoPoster 走多线路候选回退与 currentSource 竞态校验，全部线路失败才降级暗底占位。
  useEffect(() => {
    setPosterFailed(false);
  }, [posterUrl]);

  useEffect(() => {
    const img = posterImgRef.current as ImageWithRecovery | null;
    if (!img || !posterUrl || posterFailed) return;
    const handle = loadVideoPoster(
      img,
      posterUrl,
      () => setPosterFailed(false),
      () => setPosterFailed(true),
    );
    return () => handle.dispose();
  }, [posterFailed, posterUrl]);

  return (
    <button
      type="button"
      data-role="message-video-card"
      aria-haspopup="dialog"
      aria-label={formatVideoPreviewAriaLabel(title)}
      onClick={() => onOpen(asset)}
      className="message-video-preview elves-focus-ring group inline-flex flex-none cursor-pointer flex-col overflow-hidden rounded-[10px] border border-line bg-side p-0 text-fg"
    >
      <span
        className={cn(
          "message-video-cover relative inline-flex min-h-[60px] min-w-[min(100%,64px)] items-center justify-center bg-[#252830]",
          !showPoster && "message-video-cover-empty aspect-[16/9] w-[150px] max-[760px]:w-[120px]",
        )}
      >
        {showPoster ? (
          <img
            ref={posterImgRef}
            alt={title}
            loading="lazy"
            decoding="async"
            className="message-video-poster block h-auto w-auto max-h-[150px] max-w-[150px] max-[760px]:max-h-[120px] max-[760px]:max-w-[120px] object-contain"
          />
        ) : null}
        <span
          aria-hidden="true"
          className="message-video-badge pointer-events-none absolute left-1/2 top-1/2 inline-grid h-7 w-7 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-[#0009] text-white"
        >
          <Icon name="play" size={14} />
        </span>
      </span>
      {/* w-0 min-w-full 防止长文件名撑宽 9:16 竖屏视频卡片；按 v0.1.3 基线还原（style.css:2418）：手机端 <=760px 同步收紧左右内边距为 6px（5px 6px） */}
      <span className="message-video-name block w-0 min-w-full truncate bg-side px-2 py-[5px] max-[760px]:px-1.5 text-left text-[0.78571rem] text-fg">
        {title}
      </span>
    </button>
  );
}

function MessageImageThumb({
  asset,
  threadId,
  clientMessageId,
  imageIndex,
  totalImages,
  failed,
  retrying,
  retryErrorTitle,
  retryNonce,
  onOpen,
  onRetry,
  onMarkFailed,
  onContextMenu,
}: {
  readonly asset: TranscriptMediaAsset;
  readonly threadId?: string | null;
  readonly clientMessageId?: string | null;
  readonly imageIndex: number;
  readonly totalImages: number;
  readonly failed: boolean;
  readonly retrying: boolean;
  readonly retryErrorTitle?: string;
  readonly retryNonce: number;
  readonly onOpen: () => void;
  readonly onRetry: () => void;
  readonly onMarkFailed: () => void;
  readonly onContextMenu: (event: React.MouseEvent<HTMLElement>, imgEl: HTMLImageElement | null) => void;
}) {
  const bridgedPreviewSrc = useMemo(
    () =>
      retryNonce === 0
        ? lookupSentMediaPreview({
            threadId,
            clientMessageId,
            imageIndex,
            totalImages,
            url: asset.url,
            source: asset.source,
          })
        : null,
    [asset.source, asset.url, clientMessageId, imageIndex, retryNonce, threadId, totalImages],
  );
  const [loaded, setLoaded] = useState<boolean>(() => Boolean(bridgedPreviewSrc));
  const [showLoadingHint, setShowLoadingHint] = useState(false);
  const [candidateIndex, setCandidateIndex] = useState(0);
  const [verifiedRemoteSrc, setVerifiedRemoteSrc] = useState<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const imageLabel = resolveImageAssetAlt(asset) || "图片附件";

  // 按 6072e9be6 恢复（LP-0389）：旧位置 assets/harness/attachments.js:861-919
  // 每条缩略图线路只尝试一次，再回退原图；显式重试时重新创建尝试列表（LP-0389 按 6072e9be6 恢复）。
  const candidates = useMemo(() => {
    const list = buildImageRecoveryCandidates(asset.url, asset.mime);
    return list.length > 0 ? list : asset.url ? [asset.url] : [];
  }, [asset.mime, asset.url]);

  const usingBridgedPreview = Boolean(bridgedPreviewSrc) && !verifiedRemoteSrc;
  const activeSrc = verifiedRemoteSrc ?? bridgedPreviewSrc ?? candidates[candidateIndex] ?? asset.url;
  const isRemoteMedia = isSupportedMessageImageSource(activeSrc);
  const effectiveLoaded = loaded || Boolean(bridgedPreviewSrc) || Boolean(verifiedRemoteSrc);

  useIsomorphicLayoutEffect(() => {
    setCandidateIndex(0);
    setVerifiedRemoteSrc(null);
    if (bridgedPreviewSrc) {
      setLoaded(true);
      setShowLoadingHint(false);
      return;
    }
    const imgEl = imgRef.current;
    if (imgEl && imgEl.complete && imgEl.naturalWidth > 0) {
      setLoaded(true);
      setShowLoadingHint(false);
      return;
    }
    setLoaded(false);
    setShowLoadingHint(false);
    const timer = setTimeout(() => {
      setShowLoadingHint(true);
    }, IMAGE_LOADING_LABEL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [asset.mime, asset.url, bridgedPreviewSrc, retryNonce]);

  useEffect(() => {
    if (effectiveLoaded) {
      setShowLoadingHint(false);
    }
  }, [effectiveLoaded]);

  // 命中发送前本地预览直显时，后台静默预解码正式媒体候选线路；解码就绪后同节点无缝切源，避免 /thumbnail 404 或 URL 切换造成闪白。
  useEffect(() => {
    if (!bridgedPreviewSrc || !asset.url || bridgedPreviewSrc === asset.url || candidates.length === 0) return;
    if (typeof Image !== "function") return;
    let cancelled = false;
    let idx = 0;
    let preloader: HTMLImageElement | null = null;

    const tryNext = () => {
      if (cancelled) return;
      const target = candidates[idx++];
      if (!target) {
        const isInlinePreview = /^data:image\//iu.test(bridgedPreviewSrc) || /^blob:/iu.test(bridgedPreviewSrc);
        if (!isInlinePreview) {
          onMarkFailed();
        }
        return;
      }
      preloader = new Image();
      if (isSupportedMessageImageSource(target)) {
        preloader.crossOrigin = "anonymous";
      }
      preloader.onload = () => {
        if (cancelled || !preloader || preloader.naturalWidth <= 0) return;
        rememberDecodedAttachmentPreview(asset.url, target);
        setVerifiedRemoteSrc(target);
        setLoaded(true);
      };
      preloader.onerror = () => {
        if (cancelled) return;
        tryNext();
      };
      preloader.src = target;
    };

    tryNext();
    return () => {
      cancelled = true;
      if (preloader) {
        preloader.onload = null;
        preloader.onerror = null;
      }
    };
  }, [asset.url, bridgedPreviewSrc, candidates, onMarkFailed]);

  if (failed) {
    return (
      <button
        type="button"
        disabled={retrying}
        aria-busy={retrying ? "true" : "false"}
        title={retryErrorTitle || `图片不可用：${imageLabel}，点击重新加载`}
        aria-label={`重新加载图片：${imageLabel}`}
        onClick={() => {
          onRetry();
        }}
        // 用户要求（2026-12-22）：已发送消息的失败图片占位按钮去除 hover 高亮，仅保留手型光标与键盘焦点环。
        className="attachment-placeholder image-load-retry elves-focus-ring inline-flex h-20 w-20 flex-none flex-col items-center justify-center gap-1 rounded-[8px] border border-dashed border-line bg-side px-1.5 text-[0.78571rem] text-muted cursor-pointer disabled:cursor-wait disabled:opacity-60 max-[760px]:h-[50px] max-[760px]:w-[50px]"
      >
        <Icon name="refresh" size={13} />
        <span className="leading-tight">重试图片</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      data-role="message-image-thumb"
      aria-label={imageLabel ? `预览图片：${imageLabel}` : "预览图片"}
      onClick={onOpen}
      onContextMenu={event => {
        const imgEl = event.currentTarget.querySelector("img");
        onContextMenu(event, imgEl);
      }}
      className={cn(
        // 用户要求（2026-12-22）：已发送消息的图片缩略图去除 hover 透明度变化，仅保留手型光标与键盘焦点环。
        "message-image elves-focus-ring relative block h-20 w-20 flex-none cursor-pointer overflow-hidden rounded-[8px] border border-line bg-side p-0 max-[760px]:h-[50px] max-[760px]:w-[50px]",
        !effectiveLoaded && "message-image-loading",
      )}
    >
      {!effectiveLoaded && showLoadingHint ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 flex items-center justify-center px-1 text-center text-[0.71429rem] leading-tight text-muted"
        >
          正在加载图片…
        </span>
      ) : null}
      <img
        ref={imgRef}
        key={retryNonce}
        src={activeSrc}
        crossOrigin={isRemoteMedia ? "anonymous" : undefined}
        data-remote-media={isSupportedMessageImageSource(asset.url) ? asset.url : undefined}
        data-original-src={asset.url}
        alt={imageLabel}
        loading={bridgedPreviewSrc ? "eager" : "lazy"}
        decoding="async"
        onLoad={event => {
          if (event.currentTarget.naturalWidth > 0) {
            if (!usingBridgedPreview) {
              rememberDecodedAttachmentPreview(asset.url, activeSrc);
            }
            setLoaded(true);
          }
        }}
        onError={() => {
          if (usingBridgedPreview) {
            setVerifiedRemoteSrc(candidates[0] ?? asset.url);
            return;
          }
          if (candidateIndex + 1 < candidates.length) {
            setCandidateIndex(prev => prev + 1);
            return;
          }
          onMarkFailed();
        }}
        className={cn("h-full w-full object-cover", !effectiveLoaded && "opacity-0")}
      />
    </button>
  );
}

/**
 * 用户消息第 1 层媒体展示（.user-attachments，对齐 items.js:59 & media.js:74,211,696,762 & style.css:2335-2336）：
 * - 用户要求已发送用户消息图片/视频与文件胶囊分属独立层；按 v0.1.3 基线还原（UIP-0153、UIP-0154、UIP-0155）：
 *   容器保持单行横向滚动（flex-nowrap、justify-start、overflow-x-auto、overflow-y-hidden、overscroll-x-contain、min-w-0），
 *   整体右对齐由外层 .user-message（items-end）承担，图片 PC 80×80px / 手机 50×50px；
 * - 正文严格禁止内联创建 <video>，视频统一渲染为封面卡片（PC <=150px、手机 <=120px，bg-side/text-fg，w-0 min-w-full 防撑宽），
 *   点击打开共享全屏视频灯箱 #video-preview-dialog；
 * - 图片缩略图挂载统一右键「复制图片」并阻断冒泡，避免被外层消息气泡右键菜单劫持；
 * - 用户要求减少会话正文鼠标悬停弹出的默认 title，由 aria-label 提供无障碍名称，不设原生 title。
 */
export function MessageMediaStrip({
  media,
  threadId,
  clientMessageId,
  onOpenImage,
  onOpenVideo,
  onRetryMedia,
  retryOwnerKey = "",
  mediaReadVersion = 0,
  isDesktopClient = false,
  isAndroidContainer = false,
  className,
}: MessageMediaStripProps) {
  const [failedIds, setFailedIds] = useState<ReadonlySet<string>>(() => new Set());
  const failedAtVersionsRef = useRef<Map<string, number>>(new Map());
  const [retryingIds, setRetryingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [retryErrorTitles, setRetryErrorTitles] = useState<Readonly<Record<string, string>>>(() => ({}));
  const [recoveredUrls, setRecoveredUrls] = useState<Readonly<Record<string, string>>>(() => ({}));
  const [retryNonces, setRetryNonces] = useState<Readonly<Record<string, number>>>(() => ({}));
  const [fallbackVideo, setFallbackVideo] = useState<TranscriptMediaAsset | null>(null);
  const [fallbackImage, setFallbackImage] = useState<TranscriptMediaAsset | null>(null);
  const mountedRef = useRef(true);
  const ownerKeyRef = useRef(retryOwnerKey);
  ownerKeyRef.current = retryOwnerKey;
  const retryingRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    retryingRef.current.clear();
    failedAtVersionsRef.current.clear();
    setRetryingIds(new Set());
    setRetryErrorTitles({});
    setRecoveredUrls({});
  }, [retryOwnerKey]);

  // 按 6072e9be6 恢复（LP-0622）：mediaReadVersion 推进后自动放弃旧版本失败占位并重试加载，避免缓存先 404 后永远卡死在失败按钮。
  useEffect(() => {
    if (mediaReadVersion <= 0) return;
    const staleIds: string[] = [];
    for (const [id, failedVer] of failedAtVersionsRef.current.entries()) {
      if (shouldAutoResetFailedImageOnMediaVersion(mediaReadVersion, failedVer)) {
        staleIds.push(id);
      }
    }
    if (staleIds.length === 0) return;
    for (const id of staleIds) failedAtVersionsRef.current.delete(id);
    setFailedIds(prev => {
      const next = new Set(prev);
      for (const id of staleIds) next.delete(id);
      return next;
    });
    setRetryNonces(prev => {
      const next = { ...prev };
      for (const id of staleIds) next[id] = (next[id] ?? 0) + 1;
      return next;
    });
  }, [mediaReadVersion]);

  const imageContextMenu = useImageContextMenu({
    isDesktopClient,
    isAndroidContainer,
    ariaLabel: "图片操作",
  });

  const handleOpenVideo = useCallback(
    (asset: TranscriptMediaAsset) => {
      if (onOpenVideo) {
        onOpenVideo(asset);
        return;
      }
      setFallbackVideo(asset);
    },
    [onOpenVideo],
  );

  const handleOpenImage = useCallback(
    (asset: TranscriptMediaAsset) => {
      if (onOpenImage) {
        onOpenImage(asset, media);
        return;
      }
      setFallbackImage(asset);
    },
    [media, onOpenImage],
  );

  if (media.length === 0) return null;
  const totalImages = media.reduce((acc, entry) => (entry.kind === "image" ? acc + 1 : acc), 0);
  let imageSlotCounter = 0;

  return (
    <>
      <div
        data-role="message-media-strip"
        // 按 v0.1.3 基线还原（UIP-0153、UIP-0154、UIP-0155）：.user-attachments 恢复 flex-nowrap、justify-start、overflow-x: auto、overflow-y: hidden（桌面与手机共用）
        className={cn(
          "user-attachments flex min-w-0 max-w-full flex-nowrap items-start justify-start gap-2 overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:thin]",
          className,
        )}
      >
        {media.map(asset => {
          if (asset.kind === "video") {
            return <MessageVideoCard key={asset.id} asset={asset} onOpen={handleOpenVideo} />;
          }

          const currentImageIndex = imageSlotCounter++;
          const overriddenUrl = recoveredUrls[asset.id];
          const effectiveAsset = overriddenUrl ? { ...asset, url: overriddenUrl, unavailable: false } : asset;
          const failed = (effectiveAsset.unavailable && !overriddenUrl) || failedIds.has(asset.id);
          return (
            <MessageImageThumb
              key={`img-slot-${currentImageIndex}`}
              asset={effectiveAsset}
              threadId={threadId}
              clientMessageId={clientMessageId}
              imageIndex={currentImageIndex}
              totalImages={totalImages}
              failed={failed}
              retrying={retryingIds.has(asset.id)}
              retryErrorTitle={retryErrorTitles[asset.id]}
              retryNonce={retryNonces[asset.id] ?? 0}
              onOpen={() => handleOpenImage(effectiveAsset)}
              onRetry={() => {
                void executeGuardedImageRetry({
                  asset: effectiveAsset,
                  readOwnerKey: () => ownerKeyRef.current,
                  isMounted: () => mountedRef.current,
                  isRetrying: () => retryingRef.current.has(asset.id),
                  setRetrying: next => {
                    if (next) retryingRef.current.add(asset.id);
                    else retryingRef.current.delete(asset.id);
                    setRetryingIds(new Set(retryingRef.current));
                  },
                  onRetryMedia,
                  onRecovered: refreshed => {
                    if (refreshed?.url) {
                      setRecoveredUrls(prev => ({ ...prev, [asset.id]: refreshed.url! }));
                    }
                    setRetryErrorTitles(prev => {
                      if (!(asset.id in prev)) return prev;
                      const next = { ...prev };
                      delete next[asset.id];
                      return next;
                    });
                    setRetryNonces(prev => ({ ...prev, [asset.id]: (prev[asset.id] ?? 0) + 1 }));
                    setFailedIds(prev => {
                      const next = new Set(prev);
                      next.delete(asset.id);
                      return next;
                    });
                  },
                  onErrorTitle: title => {
                    setRetryErrorTitles(prev => ({ ...prev, [asset.id]: title }));
                  },
                });
              }}
              onMarkFailed={() => {
                failedAtVersionsRef.current.set(asset.id, mediaReadVersion);
                setFailedIds(prev => new Set(prev).add(asset.id));
              }}
              onContextMenu={(event, imgEl) => {
                imageContextMenu.openForImage(event, () => {
                  if (imgEl) {
                    (imgEl as HTMLImageElement & { originalImageSource?: string }).originalImageSource = effectiveAsset.url;
                    return imgEl;
                  }
                  return { originalImageSource: effectiveAsset.url, src: effectiveAsset.url };
                });
              }}
            />
          );
        })}
      </div>

      {imageContextMenu.contextMenuNode}

      {/* 当外层尚未传入 onOpenVideo 时，自动回落至统一共享全屏视频灯箱，绝不在正文内联 <video> */}
      {fallbackVideo ? (
        <SharedVideoLightbox
          open
          src={fallbackVideo.url}
          poster={fallbackVideo.posterUrl}
          title={fallbackVideo.alt || fallbackVideo.name || "视频附件"}
          dimensions={fallbackVideo.width && fallbackVideo.height ? { width: fallbackVideo.width, height: fallbackVideo.height } : undefined}
          onClose={() => setFallbackVideo(null)}
        />
      ) : null}

      {fallbackImage ? (
        <SharedImageLightbox
          open
          onOpenChange={nextOpen => {
            if (!nextOpen) setFallbackImage(null);
          }}
          src={fallbackImage.url}
          alt={resolveImageAssetAlt(fallbackImage) || "图片附件"}
          isDesktopClient={isDesktopClient}
          isAndroidContainer={isAndroidContainer}
        />
      ) : null}
    </>
  );
}
