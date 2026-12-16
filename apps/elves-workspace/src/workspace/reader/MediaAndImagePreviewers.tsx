import { Button, ContainerDialog, ContextMenu, type ContextMenuPoint, Icon, Segmented, Spinner, StateBlock, StateStage, cn, copyImage } from "@elves/ui";
import { type CSSProperties, type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatByteSize, formatMediaTime } from "../../../../../assets/harness/format.js";
import {
  IMAGE_PREVIEW_LOAD_DELAY_MS,
  MEDIA_LOAD_TIMEOUT_MS,
  TextWindowToolbar,
  type TextWindowToolbarProps,
  UnavailableFileCard,
  type UnavailableFileCardProps,
  VideoLightboxDialog,
  type VideoLightboxDialogProps,
  activeMediaDialogClosers,
  closeActiveMediaPreviews,
} from "./MediaLightboxDialogs";
import { formatDurationCompact, isSafeImageSourceUrl, isSafeMediaStreamUrl } from "./readerModels";
import type { ReaderDiffContent, ReaderFileContent, ReaderImageDiffSide } from "./readerTypes";

/*
 * 图片静态预览与共享灯箱（#image-preview-dialog）、音视频方案 A 浮层流式播放与图片 Diff 并排对比视图。
 */

export {
  IMAGE_PREVIEW_LOAD_DELAY_MS,
  MEDIA_LOAD_TIMEOUT_MS,
  TextWindowToolbar,
  type TextWindowToolbarProps,
  UnavailableFileCard,
  type UnavailableFileCardProps,
  VideoLightboxDialog,
  type VideoLightboxDialogProps,
  closeActiveMediaPreviews,
};

const CHECKERBOARD_STYLE: CSSProperties = {
  backgroundImage: "repeating-conic-gradient(color-mix(in srgb, var(--text) 9%, transparent) 0% 25%, transparent 0% 50%)",
  backgroundSize: "16px 16px",
  backgroundPosition: "0 0",
};

/* ---------- 1. 共享图片预览弹窗（#image-preview-dialog） ---------- */

export interface ImageLightboxDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly src: string;
  readonly originalSrc?: string;
  readonly alt: string;
  readonly metaLabel?: string;
  readonly sourceOwner?: string;
  readonly allowSvg?: boolean;
  readonly isDiagram?: boolean;
  readonly loadDelayMs?: number;
  readonly loadTimeoutMs?: number;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
}

export function ImageLightboxDialog({
  open,
  onOpenChange,
  src,
  originalSrc,
  alt,
  metaLabel,
  sourceOwner,
  allowSvg = false,
  isDiagram = false,
  loadDelayMs = IMAGE_PREVIEW_LOAD_DELAY_MS,
  loadTimeoutMs = MEDIA_LOAD_TIMEOUT_MS,
  isDesktopClient = false,
  isAndroidContainer = false,
}: ImageLightboxDialogProps) {
  const safeSrc = isSafeImageSourceUrl(originalSrc || src, undefined, { allowSvg }) ? (originalSrc || src).trim() : null;
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [phase, setPhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [showSpinner, setShowSpinner] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [naturalReady, setNaturalReady] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ open: boolean; point: ContextMenuPoint | null }>({ open: false, point: null });
  const closeSelfRef = useRef(() => onOpenChange(false));
  closeSelfRef.current = () => onOpenChange(false);

  useEffect(() => {
    if (!open || !safeSrc) {
      setPhase("idle");
      setShowSpinner(false);
      setErrorText(null);
      setNaturalReady(false);
      setCtxMenu({ open: false, point: null });
      return;
    }
    const closer = () => closeSelfRef.current();
    closeActiveMediaPreviews(closer);
    activeMediaDialogClosers.add(closer);
    setPhase("loading");
    setShowSpinner(false);
    setErrorText(null);
    setNaturalReady(false);

    // 用户要求图片预览加载态不再渲染「取消」按钮（已有点击遮罩/Esc 关闭弹窗能力）；
    // 若长时间读取不到图片，由下方 15 秒超时计时器切入超时说明，避免无限转圈。
    const delayTimer = setTimeout(() => setShowSpinner(true), loadDelayMs);
    const timeoutTimer = setTimeout(() => {
      setPhase("error");
      setShowSpinner(false);
      setErrorText("图片读取超时，请检查连接后重试。");
    }, loadTimeoutMs);

    return () => {
      clearTimeout(delayTimer);
      clearTimeout(timeoutTimer);
      activeMediaDialogClosers.delete(closer);
    };
  }, [loadDelayMs, loadTimeoutMs, open, safeSrc]);

  if (!open || !safeSrc) return null;

  const handleImageContextMenu = (event: MouseEvent<HTMLImageElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setCtxMenu({ open: true, point: { x: event.clientX, y: event.clientY } });
  };

  return (
    <>
      <ContainerDialog
        open={open}
        onOpenChange={onOpenChange}
        title={alt || "图片预览"}
        description={metaLabel || undefined}
        className="w-[min(90vw,1200px)] max-h-[min(92dvh,880px)]"
        bodyClassName="p-0 overflow-hidden"
      >
        <div
          id="image-preview-dialog"
          data-image-preview-dialog="true"
          data-source-owner={sourceOwner || undefined}
          data-loading={phase === "loading" ? "true" : "false"}
          style={CHECKERBOARD_STYLE}
          onClick={event => {
            if (event.target === event.currentTarget) onOpenChange(false);
          }}
          className="relative flex min-h-[360px] flex-1 items-center justify-center overflow-hidden bg-side/40 p-4"
        >
          <img
            ref={imgRef}
            src={safeSrc}
            data-original-src={safeSrc}
            alt={alt}
            draggable={false}
            onContextMenu={handleImageContextMenu}
            onLoad={event => {
              const el = event.currentTarget;
              setPhase("ready");
              setShowSpinner(false);
              setErrorText(null);
              setNaturalReady(el.naturalWidth > 0 && el.naturalHeight > 0);
            }}
            onError={() => {
              setPhase("error");
              setShowSpinner(false);
              setNaturalReady(false);
              setErrorText("图片加载失败，可能已损坏或地址已失效。");
            }}
            style={{ maxWidth: "100%", maxHeight: "78dvh", objectFit: "contain" }}
            className={cn(
              "image-preview-image block rounded-[4px] shadow-sm",
              isDiagram && "image-preview-diagram bg-bg",
              !naturalReady && "pointer-events-none opacity-0",
            )}
          />

          {phase === "loading" && showSpinner ? (
            <div role="status" data-image-preview-loading="true" className="pointer-events-none absolute inset-0 flex items-center justify-center bg-bg/55">
              <div className="flex items-center gap-2 rounded-full border border-line bg-bg/95 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-fg shadow-sm">
                <Spinner size={14} />
                <span>正在加载图片…</span>
              </div>
            </div>
          ) : null}

          {phase === "error" && errorText ? (
            <div role="alert" data-image-preview-error="true" className="pointer-events-none absolute inset-0 flex items-center justify-center bg-bg/70 p-4">
              <div className="rounded-[8px] border border-line bg-bg px-4 py-2.5 text-[length:var(--control-font-size-sm,12px)] text-danger-text shadow-sm">
                {errorText}
              </div>
            </div>
          ) : null}
        </div>
      </ContainerDialog>

      <ContextMenu
        open={ctxMenu.open}
        anchorPoint={ctxMenu.point}
        onOpenChange={next => {
          if (!next) setCtxMenu({ open: false, point: null });
        }}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
        ariaLabel="图片操作"
        items={[
          {
            id: "copy-image",
            label: "复制图片",
            icon: <Icon name="copy" size={14} />,
            onSelect: () => {
              void copyImage(imgRef.current ?? { originalImageSource: safeSrc, src: safeSrc });
            },
          },
        ]}
      />
    </>
  );
}

/* ---------- 2. 文件页静态图片预览 ---------- */

export interface ImageFilePreviewerProps {
  readonly filePath: string;
  readonly fileData: ReaderFileContent;
  readonly visible?: boolean;
  readonly sourceOwner?: string;
  readonly onOpenInDefaultApp?: (path: string) => void;
  readonly onDownloadFile?: (path: string) => void;
}

export function ImageFilePreviewer({ filePath, fileData, visible = true, sourceOwner, onOpenInDefaultApp, onDownloadFile }: ImageFilePreviewerProps) {
  // 用户要求文件预览增加 ICO 格式支持；浏览器原生渲染 image/x-icon（含多尺寸帧）。
  const rawSource = fileData.imageUrl || fileData.dataUrl || "";
  const safeSrc = isSafeImageSourceUrl(rawSource) ? rawSource.trim() : null;
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(() =>
    fileData.width && fileData.height ? { w: fileData.width, h: fileData.height } : null,
  );
  const [loadError, setLoadError] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    setLoadError(false);
    setNaturalSize(fileData.width && fileData.height ? { w: fileData.width, h: fileData.height } : null);
  }, [rawSource, fileData.width, fileData.height]);

  useEffect(() => {
    if (!visible) setLightboxOpen(false);
  }, [visible]);

  const metaParts = useMemo(() => {
    const parts: string[] = [];
    if (naturalSize) parts.push(`${naturalSize.w} × ${naturalSize.h}`);
    if (fileData.mime) parts.push(fileData.mime);
    if (typeof fileData.size === "number") parts.push(formatByteSize(fileData.size));
    return parts.join(" · ");
  }, [naturalSize, fileData.mime, fileData.size]);

  if (!safeSrc) {
    return (
      <StateStage className="px-4">
        <StateBlock
          kind="permission"
          title="已拦截不受信任的图片地址"
          description="图片预览仅允许安全的图片 Data URL 或同源受控路径。"
          actions={
            onOpenInDefaultApp ? (
              <Button variant="secondary" size="sm" onClick={() => onOpenInDefaultApp(filePath)}>
                在本地默认应用打开
              </Button>
            ) : undefined
          }
        />
      </StateStage>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-reader-preview="image">
      <div className="flex h-7 min-h-7 shrink-0 items-center justify-between gap-2 border-b border-line bg-side/60 px-3">
        <span className="truncate font-mono text-[length:var(--control-font-size-sm,12px)] text-muted tabular-nums">{metaParts || "图片预览"}</span>
      </div>

      {loadError ? (
        <StateStage className="px-4">
          <StateBlock
            kind="error"
            title="图片解码失败"
            description="该图片可能已损坏、格式不受浏览器支持或地址已失效。"
            actions={
              <>
                <Button variant="secondary" size="sm" onClick={() => setLoadError(false)}>
                  重试
                </Button>
                {onOpenInDefaultApp ? (
                  <Button variant="secondary" size="sm" onClick={() => onOpenInDefaultApp(filePath)}>
                    本地应用打开
                  </Button>
                ) : null}
                {onDownloadFile ? (
                  <Button variant="secondary" size="sm" onClick={() => onDownloadFile(filePath)}>
                    下载
                  </Button>
                ) : null}
              </>
            }
          />
        </StateStage>
      ) : (
        // 用户要求文件页内图片仅作静态完整展示、禁止页内滚动与滚轮缩放；
        // 点击图片后复用现有图片预览弹窗（#image-preview-dialog），PC 端弹窗覆盖整个 Harness 可视区域并完整展示图片，右键继续保留“复制图片”。
        <div style={CHECKERBOARD_STYLE} className="file-image-viewport flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-side/30 p-4">
          <button
            type="button"
            aria-haspopup="dialog"
            aria-label={`放大查看图片：${filePath}`}
            onClick={() => setLightboxOpen(true)}
            className="file-image-trigger elves-focus-ring inline-flex max-h-full max-w-full cursor-zoom-in items-center justify-center rounded-[6px] border-0 bg-transparent p-0"
          >
            <img
              src={safeSrc}
              alt={filePath}
              draggable={false}
              decoding="async"
              onLoad={event => {
                const img = event.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
                }
              }}
              onError={() => setLoadError(true)}
              className="block max-h-full max-w-full rounded-[4px] object-contain"
            />
          </button>
        </div>
      )}

      <ImageLightboxDialog
        open={lightboxOpen && visible}
        onOpenChange={setLightboxOpen}
        src={safeSrc}
        originalSrc={safeSrc}
        alt={filePath}
        metaLabel={metaParts}
        sourceOwner={sourceOwner}
      />
    </div>
  );
}

/* ---------- 3. 音视频流式播放（带安全 URL 校验与方案 A 浮层） ---------- */

export interface MediaFilePreviewerProps {
  readonly filePath: string;
  readonly kind: "audio" | "video";
  readonly fileData: ReaderFileContent;
  readonly visible?: boolean;
  readonly onOpenVideoPreview?: (payload: { src: string; poster?: string; title: string; initialTime: number; autoplay: boolean }) => void;
  readonly onOpenInDefaultApp?: (path: string) => void;
  readonly onDownloadFile?: (path: string) => void;
}

export function MediaFilePreviewer({
  filePath,
  kind,
  fileData,
  visible = true,
  onOpenVideoPreview,
  onOpenInDefaultApp,
  onDownloadFile,
}: MediaFilePreviewerProps) {
  const safeMediaUrl = isSafeMediaStreamUrl(fileData.mediaUrl) ? fileData.mediaUrl?.trim() : null;
  const safePosterUrl = fileData.posterUrl && isSafeImageSourceUrl(fileData.posterUrl) ? fileData.posterUrl.trim() : undefined;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [hasStarted, setHasStarted] = useState(false);
  const [hasFrame, setHasFrame] = useState(Boolean(safePosterUrl));
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState<number>(typeof fileData.duration === "number" ? fileData.duration : 0);
  const [naturalDim, setNaturalDim] = useState<{ w: number; h: number } | null>(() =>
    fileData.width && fileData.height ? { w: fileData.width, h: fileData.height } : null,
  );
  const [overlay, setOverlay] = useState<{ kind: "none" | "loading" | "error"; message: string }>({ kind: "none", message: "" });
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [fullscreenStartTime, setFullscreenStartTime] = useState(0);
  const delayRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = useCallback(() => {
    if (delayRef.current) clearTimeout(delayRef.current);
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    delayRef.current = null;
    timeoutRef.current = null;
  }, []);

  const scheduleLoading = useCallback(() => {
    clearTimers();
    delayRef.current = setTimeout(() => {
      setOverlay(prev => (prev.kind === "error" ? prev : { kind: "loading", message: kind === "video" ? "正在加载视频…" : "正在加载音频…" }));
    }, IMAGE_PREVIEW_LOAD_DELAY_MS);
    timeoutRef.current = setTimeout(() => {
      setOverlay({ kind: "error", message: `${kind === "video" ? "视频" : "音频"}加载超时，请重试。` });
    }, MEDIA_LOAD_TIMEOUT_MS);
  }, [clearTimers, kind]);

  useEffect(() => {
    clearTimers();
    setOverlay({ kind: "none", message: "" });
    setPlaying(false);
    setHasStarted(false);
    setHasFrame(Boolean(safePosterUrl));
    setCurrentTime(0);
    setDuration(typeof fileData.duration === "number" ? fileData.duration : 0);
    setNaturalDim(fileData.width && fileData.height ? { w: fileData.width, h: fileData.height } : null);
    return clearTimers;
  }, [clearTimers, fileData.duration, fileData.height, fileData.width, safeMediaUrl, safePosterUrl]);

  useEffect(() => {
    if (!visible) {
      videoRef.current?.pause();
      audioRef.current?.pause();
      setFullscreenOpen(false);
    }
  }, [visible]);

  if (!safeMediaUrl) {
    return (
      <StateStage className="px-4">
        <StateBlock
          kind="permission"
          title="已拦截不受信任的媒体地址"
          description="音视频流式播放仅允许同源或受控相对路径（禁止 javascript:、data:text/html 或外部跨域地址）。"
          actions={
            onOpenInDefaultApp ? (
              <Button variant="secondary" size="sm" onClick={() => onOpenInDefaultApp(filePath)}>
                在本地默认应用打开
              </Button>
            ) : undefined
          }
        />
      </StateStage>
    );
  }

  const metaParts = [
    fileData.mime,
    typeof fileData.duration === "number" ? formatDurationCompact(fileData.duration * 1000) : null,
    naturalDim ? `${naturalDim.w} × ${naturalDim.h}` : null,
    typeof fileData.size === "number" ? formatByteSize(fileData.size) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const toggleVideoPlay = () => {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused) {
      setHasStarted(true);
      scheduleLoading();
      void el.play().catch(() => {
        clearTimers();
        setOverlay({ kind: "error", message: "浏览器无法播放该视频或解码中断。" });
      });
    } else {
      el.pause();
    }
  };

  const openVideoFullscreen = () => {
    const el = videoRef.current;
    const resumeAt = el && Number.isFinite(el.currentTime) ? el.currentTime : currentTime;
    el?.pause();
    if (onOpenVideoPreview) {
      onOpenVideoPreview({ src: safeMediaUrl, poster: safePosterUrl, title: filePath, initialTime: resumeAt, autoplay: false });
      return;
    }
    setFullscreenStartTime(resumeAt);
    setFullscreenOpen(true);
  };

  const aspectStyle: CSSProperties =
    naturalDim && naturalDim.w > 0 && naturalDim.h > 0
      ? { aspectRatio: `${naturalDim.w} / ${naturalDim.h}`, maxHeight: "min(600px, calc(100dvh - 200px))", maxWidth: "100%" }
      : { maxHeight: "min(600px, calc(100dvh - 200px))", maxWidth: "100%" };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-reader-preview={kind}>
      {metaParts ? (
        <div className="flex h-7 min-h-7 shrink-0 items-center justify-between border-b border-line bg-side/60 px-3 font-mono text-[length:var(--control-font-size-sm,12px)] text-muted">
          <span className="truncate">{metaParts}</span>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
        {kind === "video" ? (
          // 用户要求文件内视频：1) 读取视频真实尺寸按真实比例（竖屏/横屏等）显示，不再默认写死横屏；
          // 2) 未播放时展示真实封面（优先服务端缩略图，不可用时自动降级解码首帧）并始终显示居中播放按钮；
          // 3) 保留页内直接播放与统一轻量底部控制栏，右下角唯一全屏按钮直连 #video-preview-dialog（不覆盖整个 Harness）。
          <div
            ref={stageRef}
            style={aspectStyle}
            className={cn(
              "file-video-stage relative flex flex-col overflow-hidden rounded-[8px] border border-line bg-black",
              !safePosterUrl && !hasFrame && "is-no-poster min-h-[200px] min-w-[280px]",
            )}
          >
            <video
              key={`${safeMediaUrl}:${retrySeq}`}
              ref={videoRef}
              controls={false}
              preload="none"
              playsInline
              disablePictureInPicture
              controlsList="nodownload noremoteplayback"
              poster={safePosterUrl}
              aria-label={`视频预览：${filePath}`}
              src={fullscreenOpen ? undefined : safeMediaUrl}
              onClick={toggleVideoPlay}
              onLoadedMetadata={event => {
                const el = event.currentTarget;
                if (el.videoWidth > 0 && el.videoHeight > 0) setNaturalDim({ w: el.videoWidth, h: el.videoHeight });
                if (Number.isFinite(el.duration)) setDuration(el.duration);
              }}
              onLoadedData={() => setHasFrame(true)}
              onTimeUpdate={event => setCurrentTime(event.currentTarget.currentTime)}
              onWaiting={scheduleLoading}
              onPlaying={() => {
                clearTimers();
                setPlaying(true);
                setHasFrame(true);
                setOverlay({ kind: "none", message: "" });
              }}
              onPause={() => {
                clearTimers();
                setPlaying(false);
                setOverlay(prev => (prev.kind === "loading" ? { kind: "none", message: "" } : prev));
              }}
              onEnded={() => setPlaying(false)}
              onError={() => {
                clearTimers();
                setPlaying(false);
                setOverlay({ kind: "error", message: "浏览器无法解码该视频格式或 Range 流读取中断。" });
              }}
              className="h-full w-full object-contain"
            />

            {!playing && overlay.kind === "none" ? (
              <button
                type="button"
                aria-label="播放视频"
                onClick={toggleVideoPlay}
                className="elves-focus-ring absolute inset-0 m-auto grid h-12 w-12 place-items-center rounded-full border border-white/25 bg-black/55 text-white cursor-pointer hover:bg-black/75"
              >
                <Icon name="play" size={20} />
              </button>
            ) : null}

            {!hasStarted && !safePosterUrl && !hasFrame && overlay.kind === "none" ? (
              <span className="pointer-events-none absolute left-2 top-2 rounded-full bg-black/60 px-2 py-0.5 text-[11px] text-white/85">无首帧预览</span>
            ) : null}

            {overlay.kind === "loading" ? (
              <div role="status" className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/45">
                <div className="flex items-center gap-2 rounded-full bg-bg/95 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-fg shadow-sm">
                  <Spinner size={14} />
                  <span>{overlay.message}</span>
                </div>
              </div>
            ) : overlay.kind === "error" ? (
              <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/70 p-4 text-center">
                <span className="text-[length:var(--control-font-size-sm,12px)] text-white">{overlay.message}</span>
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setOverlay({ kind: "none", message: "" });
                      setRetrySeq(n => n + 1);
                      stageRef.current?.focus?.();
                    }}
                  >
                    重试
                  </Button>
                  {onOpenInDefaultApp ? (
                    <Button variant="secondary" size="sm" onClick={() => onOpenInDefaultApp(filePath)}>
                      本地打开
                    </Button>
                  ) : null}
                  {onDownloadFile ? (
                    <Button variant="secondary" size="sm" onClick={() => onDownloadFile(filePath)}>
                      下载
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}

            <div className="flex shrink-0 items-center gap-2 bg-black/80 px-2.5 py-1.5 text-[11px] text-white">
              <button
                type="button"
                aria-label={playing ? "暂停" : "播放"}
                onClick={toggleVideoPlay}
                className="elves-focus-ring inline-grid h-6 w-6 place-items-center rounded-[4px] border-0 bg-transparent text-white cursor-pointer hover:bg-white/15"
              >
                <Icon name={playing ? "pause" : "play"} size={13} />
              </button>
              <span className="shrink-0 font-mono tabular-nums">
                {formatMediaTime(currentTime)} / {formatMediaTime(duration)}
              </span>
              <input
                type="range"
                aria-label="播放进度"
                min={0}
                max={duration > 0 ? duration : 1}
                step={0.1}
                value={Math.min(currentTime, duration > 0 ? duration : 1)}
                onChange={event => {
                  const nextTime = Number(event.currentTarget.value);
                  setCurrentTime(nextTime);
                  if (videoRef.current) videoRef.current.currentTime = nextTime;
                }}
                className="min-w-0 flex-1 accent-white"
              />
              <button
                type="button"
                aria-label="弹窗放大播放"
                title="弹窗放大播放"
                onClick={openVideoFullscreen}
                className="elves-focus-ring inline-grid h-6 w-6 shrink-0 place-items-center rounded-[4px] border-0 bg-transparent text-white cursor-pointer hover:bg-white/15"
              >
                <Icon name="externalLink" size={13} />
              </button>
            </div>
          </div>
        ) : (
          <div className="relative flex w-full max-w-[480px] flex-col gap-3 rounded-[10px] border border-line bg-side p-4">
            <div className="flex items-center gap-2 text-[length:var(--control-font-size-md,13px)] font-medium text-fg">
              <Icon name="play" size={16} className="text-accent-solid" />
              <span className="min-w-0 flex-1 truncate">{filePath}</span>
            </div>
            <audio
              key={`${safeMediaUrl}:${retrySeq}`}
              ref={audioRef}
              controls
              preload="none"
              controlsList="nodownload noremoteplayback"
              aria-label={`音频预览：${filePath}`}
              src={safeMediaUrl}
              onWaiting={scheduleLoading}
              onPlaying={() => {
                clearTimers();
                setOverlay({ kind: "none", message: "" });
              }}
              onPause={() => {
                clearTimers();
                setOverlay(prev => (prev.kind === "loading" ? { kind: "none", message: "" } : prev));
              }}
              onError={() => {
                clearTimers();
                setOverlay({ kind: "error", message: "浏览器无法解码该音频格式或 Range 流读取中断。" });
              }}
              className="w-full"
            />
            {overlay.kind === "loading" ? (
              <div role="status" className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[10px] bg-bg/65">
                <div className="flex items-center gap-2 rounded-full border border-line bg-bg px-3 py-1 text-[length:var(--control-font-size-sm,12px)] text-fg shadow-sm">
                  <Spinner size={14} />
                  <span>{overlay.message}</span>
                </div>
              </div>
            ) : overlay.kind === "error" ? (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 rounded-[6px] border border-line bg-bg px-3 py-1.5 text-[12px] text-danger-text"
              >
                <span>{overlay.message}</span>
                <Button
                  variant="secondary"
                  size="sm"
                  compact
                  onClick={() => {
                    setOverlay({ kind: "none", message: "" });
                    setRetrySeq(n => n + 1);
                  }}
                >
                  重试
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </div>

      {kind === "video" ? (
        <VideoLightboxDialog
          open={fullscreenOpen && visible}
          onOpenChange={(next, resumeTime) => {
            setFullscreenOpen(next);
            if (!next && typeof resumeTime === "number" && Number.isFinite(resumeTime)) {
              setCurrentTime(resumeTime);
              if (videoRef.current) {
                try {
                  videoRef.current.currentTime = resumeTime;
                } catch {}
              }
            }
          }}
          src={safeMediaUrl}
          poster={safePosterUrl}
          title={filePath}
          initialTime={fullscreenStartTime}
        />
      ) : null}
    </div>
  );
}

/* ---------- 4. 图片 Diff 并排对比视图 ---------- */

type ImageDiffLayoutMode = "side-by-side" | "before" | "after";

function resolveImageSideSrc(side: ReaderImageDiffSide | null | undefined): string | null {
  if (!side || !side.exists) return null;
  const candidate = side.dataUrl || side.url || "";
  return isSafeImageSourceUrl(candidate) ? candidate.trim() : null;
}

export interface ImageDiffPreviewerProps {
  readonly filePath: string;
  readonly diffData: ReaderDiffContent;
  readonly visible?: boolean;
}

export function ImageDiffPreviewer({ filePath, diffData, visible = true }: ImageDiffPreviewerProps) {
  const [layoutMode, setLayoutMode] = useState<ImageDiffLayoutMode>("side-by-side");
  const [lightboxState, setLightboxState] = useState<{ open: boolean; src: string; label: string; meta: string }>({
    open: false,
    src: "",
    label: "",
    meta: "",
  });

  useEffect(() => {
    if (!visible) setLightboxState(prev => (prev.open ? { ...prev, open: false } : prev));
  }, [visible]);

  const beforeSrc = resolveImageSideSrc(diffData.before);
  const afterSrc = resolveImageSideSrc(diffData.after);

  const renderCard = (sideKey: "before" | "after", heading: string, side: ReaderImageDiffSide | null | undefined, src: string | null) => {
    const meta = [
      side?.mime || "图片",
      typeof side?.size === "number" ? formatByteSize(side.size) : null,
      side?.width && side?.height ? `${side.width}×${side.height}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <figure key={sideKey} data-image-diff-side={sideKey} className="m-0 flex min-w-0 flex-1 flex-col overflow-hidden rounded-[8px] border border-line bg-bg">
        <figcaption className="flex items-center justify-between gap-2 border-b border-line bg-side px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)]">
          <span className="font-semibold text-fg">{heading}</span>
          <span className="truncate font-mono text-[length:var(--menu-description-font-size,11px)] text-muted tabular-nums">
            {side?.exists === false ? "不存在" : meta}
          </span>
        </figcaption>
        <div style={CHECKERBOARD_STYLE} className="flex min-h-[200px] flex-1 items-center justify-center p-3">
          {side?.exists === false ? (
            <span className="text-[length:var(--control-font-size-sm,12px)] text-muted">此侧不存在文件</span>
          ) : src ? (
            <button
              type="button"
              aria-haspopup="dialog"
              aria-label={`放大查看${heading}：${filePath}`}
              onClick={() => setLightboxState({ open: true, src, label: `${filePath} · ${heading}`, meta })}
              className="file-image-trigger elves-focus-ring inline-flex max-w-full cursor-zoom-in items-center justify-center border-0 bg-transparent p-0"
            >
              <img src={src} alt={`${filePath} · ${heading}`} draggable={false} className="max-h-[420px] max-w-full object-contain" />
            </button>
          ) : (
            <span className="text-[length:var(--control-font-size-sm,12px)] text-muted">图片预览不可用，可能超出读取限制或来源不受信任。</span>
          )}
        </div>
      </figure>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-reader-preview="image-diff">
      <div className="flex shrink-0 items-center justify-between gap-2">
        <span className="text-[length:var(--control-font-size-sm,12px)] text-muted">图片差异对比（点击图片可放大查看）</span>
        <Segmented<ImageDiffLayoutMode>
          size="sm"
          ariaLabel="切换图片对比方式"
          value={layoutMode}
          onValueChange={setLayoutMode}
          options={[
            { value: "side-by-side", label: "并排" },
            { value: "before", label: "旧图" },
            { value: "after", label: "新图" },
          ]}
        />
      </div>

      <div className={cn("min-h-0 flex-1 overflow-auto", layoutMode === "side-by-side" ? "grid grid-cols-1 gap-3 md:grid-cols-2" : "flex flex-col")}>
        {layoutMode !== "after" ? renderCard("before", "修改前", diffData.before, beforeSrc) : null}
        {layoutMode !== "before" ? renderCard("after", "修改后", diffData.after, afterSrc) : null}
      </div>

      <ImageLightboxDialog
        open={lightboxState.open && visible}
        onOpenChange={open => setLightboxState(prev => ({ ...prev, open }))}
        src={lightboxState.src}
        originalSrc={lightboxState.src}
        alt={lightboxState.label}
        metaLabel={lightboxState.meta}
      />
    </div>
  );
}
