// 会话区媒体灯箱薄包装与用户消息附件媒体条（底座 B + I-01~I-05 + V-02）：
// - MediaLightbox 直接委托 SharedImageLightbox（透明 #000b 无白框/无棋盘格/无底栏胶囊/无下载钮/完整缩放与右键复制）；
// - VideoLightbox 直接委托 SharedVideoLightbox（透明 #000b 无原生 controls、等宽自绘 3 控件栏、延迟取流与方案 A/C）；
// - MessageMediaStrip 彻底禁止正文内联 <video>，按 V-02 还原 150px/120px bg-side/text-fg 防撑宽卡片，
//   按 v0.1.3 基线还原（UIP-0153、UIP-0154、UIP-0155）保持单行横向滚动（flex-nowrap / justify-start / overflow-x-auto / overflow-y-hidden）+ 加载占位态 + 图片右键「复制图片」。

import { Icon, cn } from "@elves/ui";
import { useCallback, useState } from "react";
import { SharedImageLightbox, SharedVideoLightbox, useImageContextMenu } from "../media";
import { deriveMediaFileName } from "../workspaceViewProjectors";
import type { TranscriptMediaAsset } from "./conversationCoreModel";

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
  readonly isFlowchart?: boolean;
  readonly isDiagram?: boolean;
  readonly allowSvg?: boolean;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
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
  isFlowchart = false,
  isDiagram = false,
  allowSvg = false,
  isDesktopClient = false,
  isAndroidContainer = false,
}: MediaLightboxProps) {
  const imageItems = (items ?? []).filter(item => item.kind === "image" && Boolean(item.url));
  const currentItem = imageItems[activeIndex] ?? null;
  const effectiveSrc = currentItem?.url || src;
  // 按 v0.1.3 基线还原（UIP-0156、UIP-0294）：灯箱优先透传提取到的文件名，避免退化为硬编码「图片附件」或覆盖下层基线兜底
  const effectiveAlt = resolveImageAssetAlt(currentItem) || alt;
  const effectiveIsDiagram = isDiagram || isFlowchart;

  return (
    <SharedImageLightbox
      open={open}
      onOpenChange={onOpenChange}
      src={effectiveSrc}
      alt={effectiveAlt}
      isDiagram={effectiveIsDiagram}
      allowSvg={allowSvg || effectiveIsDiagram}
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

export interface MessageMediaStripProps {
  readonly media: readonly TranscriptMediaAsset[];
  readonly onOpenImage?: (asset: TranscriptMediaAsset, allMedia: readonly TranscriptMediaAsset[]) => void;
  readonly onOpenVideo?: (asset: TranscriptMediaAsset) => void;
  readonly onRetryMedia?: (asset: TranscriptMediaAsset) => void;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly className?: string;
}

function MessageVideoCard({ asset, onOpen }: { readonly asset: TranscriptMediaAsset; readonly onOpen: (asset: TranscriptMediaAsset) => void }) {
  const [posterFailed, setPosterFailed] = useState(false);
  const title = asset.alt || asset.name || "视频附件";
  const showPoster = Boolean(asset.posterUrl) && !posterFailed;

  return (
    <button
      type="button"
      data-role="message-video-card"
      aria-haspopup="dialog"
      aria-label={`播放视频：${title}`}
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
            src={asset.posterUrl}
            alt={title}
            loading="lazy"
            decoding="async"
            onError={() => setPosterFailed(true)}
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
  failed,
  onOpen,
  onRetry,
  onMarkFailed,
  onContextMenu,
}: {
  readonly asset: TranscriptMediaAsset;
  readonly failed: boolean;
  readonly onOpen: () => void;
  readonly onRetry: () => void;
  readonly onMarkFailed: () => void;
  readonly onContextMenu: (event: React.MouseEvent<HTMLElement>, imgEl: HTMLImageElement | null) => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const imageLabel = resolveImageAssetAlt(asset) || "图片附件";

  if (failed) {
    return (
      <button
        type="button"
        aria-label={`重新加载图片：${imageLabel}`}
        onClick={() => {
          setLoaded(false);
          onRetry();
        }}
        className="elves-focus-ring inline-flex h-20 w-20 flex-none flex-col items-center justify-center gap-1 rounded-[8px] border border-dashed border-line bg-side px-1.5 text-[0.78571rem] text-muted cursor-pointer hover:bg-hover hover:text-fg max-[760px]:h-[50px] max-[760px]:w-[50px]"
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
        "message-image elves-focus-ring relative block h-20 w-20 flex-none cursor-pointer overflow-hidden rounded-[8px] border border-line bg-side p-0 transition-opacity hover:opacity-90 max-[760px]:h-[50px] max-[760px]:w-[50px]",
        !loaded && "message-image-loading",
      )}
    >
      {!loaded ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 flex items-center justify-center px-1 text-center text-[0.71429rem] leading-tight text-muted"
        >
          正在加载图片…
        </span>
      ) : null}
      <img
        src={asset.url}
        data-original-src={asset.url}
        alt={imageLabel}
        loading="lazy"
        decoding="async"
        onLoad={event => {
          if (event.currentTarget.naturalWidth > 0) setLoaded(true);
        }}
        onError={onMarkFailed}
        className={cn("h-full w-full object-cover", !loaded && "opacity-0")}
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
  onOpenImage,
  onOpenVideo,
  onRetryMedia,
  isDesktopClient = false,
  isAndroidContainer = false,
  className,
}: MessageMediaStripProps) {
  const [failedIds, setFailedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [fallbackVideo, setFallbackVideo] = useState<TranscriptMediaAsset | null>(null);
  const [fallbackImage, setFallbackImage] = useState<TranscriptMediaAsset | null>(null);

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

          const failed = asset.unavailable || failedIds.has(asset.id);
          return (
            <MessageImageThumb
              key={asset.id}
              asset={asset}
              failed={failed}
              onOpen={() => handleOpenImage(asset)}
              onRetry={() => {
                setFailedIds(prev => {
                  const next = new Set(prev);
                  next.delete(asset.id);
                  return next;
                });
                onRetryMedia?.(asset);
              }}
              onMarkFailed={() => setFailedIds(prev => new Set(prev).add(asset.id))}
              onContextMenu={(event, imgEl) => {
                imageContextMenu.openForImage(event, () => {
                  if (imgEl) {
                    (imgEl as HTMLImageElement & { originalImageSource?: string }).originalImageSource = asset.url;
                    return imgEl;
                  }
                  return { originalImageSource: asset.url, src: asset.url };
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
