import { Button, DialogBackdrop, DialogClose, DialogPopup, DialogPortal, DialogRoot, DialogViewport, Icon, cn } from "@elves/ui";
import { useCallback, useEffect, useState } from "react";
import type { TranscriptMediaAsset } from "./conversationCoreModel";

export interface MediaLightboxProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly src: string;
  readonly alt?: string;
  readonly items?: readonly TranscriptMediaAsset[];
  readonly activeIndex?: number;
  readonly onActiveIndexChange?: (nextIndex: number) => void;
  readonly isFlowchart?: boolean;
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;

function MediaLightboxToolbar({
  title,
  count,
  activeIndex,
  zoom,
  copied,
  onZoomOut,
  onResetZoom,
  onZoomIn,
  onCopy,
  onDownload,
}: {
  readonly title: string;
  readonly count: number;
  readonly activeIndex: number;
  readonly zoom: number;
  readonly copied: boolean;
  readonly onZoomOut: () => void;
  readonly onResetZoom: () => void;
  readonly onZoomIn: () => void;
  readonly onCopy: () => void;
  readonly onDownload: () => void;
}) {
  return (
    <div
      data-role="media-lightbox-toolbar"
      className="pointer-events-auto flex flex-wrap items-center justify-between gap-2 rounded-full border border-white/15 bg-black/65 px-3 py-1 text-white backdrop-blur-sm"
    >
      <div className="flex min-w-0 max-w-[220px] items-center gap-2">
        <span className="truncate text-[length:var(--control-font-size-sm,12px)] font-medium">{title}</span>
        {count > 1 ? (
          <span className="shrink-0 text-[length:var(--menu-description-font-size,11px)] tabular-nums text-white/75">
            {activeIndex + 1}/{count}
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Button variant="ghost" size="sm" compact aria-label="缩小" disabled={zoom <= MIN_ZOOM} onClick={onZoomOut} className="text-white hover:bg-white/15">
          −
        </Button>
        <button
          type="button"
          aria-label="重置缩放比例"
          onClick={onResetZoom}
          className="elves-focus-ring min-w-[44px] cursor-pointer rounded-[6px] border-0 bg-transparent px-1.5 py-1 text-center text-[length:var(--menu-description-font-size,11px)] tabular-nums text-white/90 hover:bg-white/15"
        >
          {Math.round(zoom * 100)}%
        </button>
        <Button variant="ghost" size="sm" compact aria-label="放大" disabled={zoom >= MAX_ZOOM} onClick={onZoomIn} className="text-white hover:bg-white/15">
          +
        </Button>
        <Button variant="ghost" size="sm" compact aria-label="复制图片" onClick={onCopy} className="text-white hover:bg-white/15">
          <Icon name={copied ? "check" : "copy"} size={14} />
          <span>{copied ? "已复制" : "复制"}</span>
        </Button>
        <Button variant="ghost" size="sm" compact aria-label="下载图片" onClick={onDownload} className="text-white hover:bg-white/15">
          <Icon name="arrowDown" size={14} />
          <span>下载</span>
        </Button>
      </div>
    </div>
  );
}

/**
 * 基于 @elves/ui Dialog 的图片/流程图放大灯箱（MediaLightbox）：
 * - 用户确认（conversation.css:856）：PC/手机资源预览框内外共用一层 #000b 遮罩，不铺灰底、不重复叠加；
 *   图片、流程图和视频均保留最大宽度 90vw、最大高度 var(--popup-max-height, 80dvh)，不因放大取消上限；
 * - 用户要求（conversation.css:856）：关闭按钮不再在顶部单独占一行，改为叠加在预览区域右上角以释放更多显示高度；
 * - 用户要求（conversation.css:964）：会话内容中的 flowchart 渲染图片支持点击放大查看，并与图片、视频共用同一个媒体预览容器；
 * - 复用 @elves/ui DialogRoot 自动登记全局浮层协调栈与 Esc 单层关闭。
 */
export function MediaLightbox({
  open,
  onOpenChange,
  src,
  alt = "预览图片",
  items,
  activeIndex = 0,
  onActiveIndexChange,
  isFlowchart = false,
}: MediaLightboxProps) {
  const [zoom, setZoom] = useState(1);
  const [copied, setCopied] = useState(false);

  const imageItems = (items ?? []).filter(item => item.kind === "image" && Boolean(item.url));
  const currentItem = imageItems[activeIndex] ?? null;
  const effectiveSrc = currentItem?.url || src;
  const effectiveAlt = currentItem?.alt || alt;

  useEffect(() => {
    if (open) {
      setZoom(1);
      setCopied(false);
    }
  }, [open, effectiveSrc]);

  const handleZoomIn = useCallback(() => {
    setZoom(prev => Math.min(MAX_ZOOM, Number((prev + ZOOM_STEP).toFixed(2))));
  }, []);

  const handleZoomOut = useCallback(() => {
    setZoom(prev => Math.max(MIN_ZOOM, Number((prev - ZOOM_STEP).toFixed(2))));
  }, []);

  const handleResetZoom = useCallback(() => {
    setZoom(1);
  }, []);

  const handleDownload = useCallback(() => {
    if (!effectiveSrc || typeof document === "undefined") return;
    const anchor = document.createElement("a");
    anchor.href = effectiveSrc;
    anchor.download = effectiveAlt || "image";
    anchor.rel = "noopener noreferrer";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  }, [effectiveAlt, effectiveSrc]);

  const handleCopyImage = useCallback(async () => {
    if (!effectiveSrc || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      if (typeof ClipboardItem === "function" && typeof fetch === "function") {
        const res = await fetch(effectiveSrc);
        const blob = await res.blob();
        if (blob.type.startsWith("image/")) {
          await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
          setCopied(true);
          return;
        }
      }
      await navigator.clipboard.writeText(effectiveSrc);
      setCopied(true);
    } catch {
      try {
        await navigator.clipboard.writeText(effectiveSrc);
        setCopied(true);
      } catch {
        // 忽略剪贴板权限拒绝
      }
    }
  }, [effectiveSrc]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        handleZoomIn();
      } else if (event.key === "-") {
        event.preventDefault();
        handleZoomOut();
      } else if (event.key === "0") {
        event.preventDefault();
        handleResetZoom();
      } else if (event.key === "ArrowLeft" && imageItems.length > 1 && activeIndex > 0) {
        event.preventDefault();
        onActiveIndexChange?.(activeIndex - 1);
      } else if (event.key === "ArrowRight" && imageItems.length > 1 && activeIndex < imageItems.length - 1) {
        event.preventDefault();
        onActiveIndexChange?.(activeIndex + 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeIndex, handleResetZoom, handleZoomIn, handleZoomOut, imageItems.length, onActiveIndexChange, open]);

  return (
    <DialogRoot open={open} onOpenChange={nextOpen => onOpenChange(nextOpen)}>
      <DialogPortal>
        <DialogBackdrop className="bg-[#000b]" />
        <DialogViewport className="p-3 max-[760px]:p-2">
          <DialogPopup
            aria-label={effectiveAlt}
            data-role="media-lightbox"
            data-flowchart={isFlowchart ? "true" : "false"}
            className="relative flex max-h-[var(--popup-max-height,80dvh)] max-w-[90vw] flex-col items-center justify-center overflow-hidden rounded-[12px] border-0 bg-transparent p-0 text-white shadow-none"
          >
            {/* 用户要求（conversation.css:856）：关闭按钮叠加在预览区域右上角以释放更多显示高度 */}
            <DialogClose
              data-role="media-lightbox-close"
              aria-label="关闭图片预览"
              className="elves-focus-ring absolute top-2 right-2 z-10 inline-grid h-8 w-8 cursor-pointer place-items-center rounded-full border border-white/20 bg-black/65 text-white hover:bg-black/85"
            >
              <Icon name="close" size={16} />
            </DialogClose>

            <div
              onWheel={event => {
                if (!event.ctrlKey && !event.metaKey) return;
                event.preventDefault();
                if (event.deltaY < 0) handleZoomIn();
                else handleZoomOut();
              }}
              className="relative flex max-h-[var(--popup-max-height,80dvh)] max-w-[90vw] items-center justify-center overflow-auto"
            >
              {imageItems.length > 1 && activeIndex > 0 ? (
                <button
                  type="button"
                  aria-label="上一张图片"
                  onClick={() => onActiveIndexChange?.(activeIndex - 1)}
                  className="elves-focus-ring absolute left-3 z-[2] inline-grid h-8 w-8 cursor-pointer place-items-center rounded-full border border-white/20 bg-black/65 text-white hover:bg-black/85"
                >
                  <Icon name="chevronLeft" size={16} />
                </button>
              ) : null}

              {effectiveSrc ? (
                <img
                  src={effectiveSrc}
                  alt={effectiveAlt}
                  style={{ transform: `scale(${zoom})`, transformOrigin: "center center" }}
                  className={cn(
                    "block max-h-[var(--popup-max-height,80dvh)] max-w-[90vw] rounded-[6px] object-contain transition-transform duration-150 motion-reduce:transition-none",
                    isFlowchart && "bg-white p-3",
                  )}
                />
              ) : null}

              {imageItems.length > 1 && activeIndex < imageItems.length - 1 ? (
                <button
                  type="button"
                  aria-label="下一张图片"
                  onClick={() => onActiveIndexChange?.(activeIndex + 1)}
                  className="elves-focus-ring absolute right-3 z-[2] inline-grid h-8 w-8 cursor-pointer place-items-center rounded-full border border-white/20 bg-black/65 text-white hover:bg-black/85"
                >
                  <Icon name="chevronRight" size={16} />
                </button>
              ) : null}
            </div>

            <div className="pointer-events-none mt-2 flex justify-center">
              <MediaLightboxToolbar
                title={effectiveAlt}
                count={imageItems.length}
                activeIndex={activeIndex}
                zoom={zoom}
                copied={copied}
                onZoomOut={handleZoomOut}
                onResetZoom={handleResetZoom}
                onZoomIn={handleZoomIn}
                onCopy={() => void handleCopyImage()}
                onDownload={handleDownload}
              />
            </div>
          </DialogPopup>
        </DialogViewport>
      </DialogPortal>
    </DialogRoot>
  );
}

export interface MessageMediaStripProps {
  readonly media: readonly TranscriptMediaAsset[];
  readonly onOpenImage?: (asset: TranscriptMediaAsset, allMedia: readonly TranscriptMediaAsset[]) => void;
  readonly onRetryMedia?: (asset: TranscriptMediaAsset) => void;
  readonly className?: string;
}

/**
 * 用户消息第 1 层媒体展示（.user-attachments，对齐 items.js:59 & media.js:74,211,696,762 & conversation.css:892）：
 * - 用户要求已发送用户消息图片/视频与文件胶囊分属独立层，单行横向滚动（flex-nowrap overflow-x-auto），图片 PC 80×80px / 手机 50×50px；
 * - 用户要求正文视频卡片保留原比例显示（含 9:16 竖屏不裁切），收紧封面宽高上限：桌面端 <=150px、手机端（<=760px）<=120px，
 *   底部文件名栏通过 w-0 min-w-full 严格跟随封面宽度省略不撑宽竖屏卡片；
 * - 用户要求减少会话正文鼠标悬停弹出的默认 title，图片链接与缩略图改由 aria-label 提供无障碍名称，不设原生 title；
 * - 用户要求重试旧图片时重读所属真实轮次（最多 12 页，仅更新同消息同 source 媒体映射，绝不合并正文/状态/游标）；
 * - 联动说明（media.js:696,762）：行内短引用芯片与有效 Codex Skill 标签支持点击/键盘打开，带 6px 位移与划词选区折叠守卫防误触。
 */
export function MessageMediaStrip({ media, onOpenImage, onRetryMedia, className }: MessageMediaStripProps) {
  const [failedIds, setFailedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [playingVideoIds, setPlayingVideoIds] = useState<ReadonlySet<string>>(() => new Set());

  if (media.length === 0) return null;

  return (
    <div
      data-role="message-media-strip"
      className={cn("user-attachments flex max-w-full flex-nowrap items-end gap-2 overflow-x-auto [scrollbar-width:thin]", className)}
    >
      {media.map(asset => {
        if (asset.kind === "video") {
          const isPlaying = playingVideoIds.has(asset.id);
          return (
            <div
              key={asset.id}
              data-role="message-video-card"
              className="message-video-card relative flex flex-none flex-col overflow-hidden rounded-[10px] border border-line bg-side"
            >
              {isPlaying ? (
                <video
                  src={asset.url}
                  poster={asset.posterUrl}
                  controls
                  autoPlay
                  playsInline
                  className="block max-h-[240px] max-w-[320px] rounded-[10px] bg-black"
                />
              ) : (
                <button
                  type="button"
                  aria-label={`播放视频：${asset.alt || "视频附件"}`}
                  onClick={() => setPlayingVideoIds(prev => new Set(prev).add(asset.id))}
                  className="elves-focus-ring group relative flex flex-col items-stretch overflow-hidden border-0 bg-black/85 p-0 text-white cursor-pointer"
                >
                  <span className="relative flex items-center justify-center">
                    {asset.posterUrl ? (
                      <img
                        src={asset.posterUrl}
                        alt={asset.alt || "视频封面"}
                        className="block h-auto w-auto max-h-[150px] max-w-[150px] max-[760px]:max-h-[120px] max-[760px]:max-w-[120px] object-contain opacity-85 transition-opacity group-hover:opacity-100"
                      />
                    ) : (
                      <span className="block h-[96px] w-[150px] max-[760px]:h-[76px] max-[760px]:w-[120px] bg-black/75" />
                    )}
                    <span className="absolute inline-flex h-8 w-8 items-center justify-center rounded-full bg-black/65 text-white shadow">
                      <Icon name="play" size={15} />
                    </span>
                  </span>
                  <span className="block w-0 min-w-full truncate bg-black/65 px-1.5 py-0.5 text-left text-[length:var(--menu-description-font-size,11px)] text-white">
                    {asset.alt || "视频附件"}
                  </span>
                </button>
              )}
            </div>
          );
        }

        const failed = asset.unavailable || failedIds.has(asset.id);
        if (failed) {
          return (
            <button
              key={asset.id}
              type="button"
              aria-label={`重新加载图片：${asset.alt || "图片附件"}`}
              onClick={() => {
                setFailedIds(prev => {
                  const next = new Set(prev);
                  next.delete(asset.id);
                  return next;
                });
                onRetryMedia?.(asset);
              }}
              className="elves-focus-ring inline-flex h-20 flex-none items-center gap-1.5 rounded-[8px] border border-dashed border-line bg-side px-3 text-[length:var(--control-font-size-sm,12px)] text-muted cursor-pointer hover:bg-hover hover:text-fg max-[760px]:h-[50px]"
            >
              <Icon name="refresh" size={13} />
              <span>重试图片</span>
            </button>
          );
        }

        return (
          <button
            key={asset.id}
            type="button"
            data-role="message-image-thumb"
            aria-label={asset.alt ? `预览图片：${asset.alt}` : "预览图片"}
            onClick={() => onOpenImage?.(asset, media)}
            className="message-image elves-focus-ring block h-20 w-20 flex-none cursor-pointer overflow-hidden rounded-[8px] border border-line bg-side p-0 transition-opacity hover:opacity-90 max-[760px]:h-[50px] max-[760px]:w-[50px]"
          >
            <img
              src={asset.url}
              alt={asset.alt || "图片附件"}
              loading="lazy"
              decoding="async"
              onError={() => setFailedIds(prev => new Set(prev).add(asset.id))}
              className="h-full w-full object-cover"
            />
          </button>
        );
      })}
    </div>
  );
}
