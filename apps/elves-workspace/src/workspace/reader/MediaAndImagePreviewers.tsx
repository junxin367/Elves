import { Button, Icon, Spinner, StateBlock, StateStage, cn } from "@elves/ui";
import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import {
  IMAGE_PREVIEW_LOAD_DELAY_MS,
  MEDIA_LOAD_TIMEOUT_MS,
  SharedImageLightbox,
  SharedVideoLightbox,
  type SharedImageLightboxProps,
  type SharedVideoLightboxProps,
  VIDEO_PREVIEW_LOADING_DELAY_MS,
  closeActiveMediaPreviews,
  releaseVideoElement,
  useImageContextMenu,
} from "../media";
import { FileVideoPreviewer } from "./FileVideoPreviewer";
import { UnavailableFileCard, type UnavailableFileCardProps, probeWorkspaceMediaHead, startMediaPlayback } from "./MediaLightboxDialogs";
import { isSafeImageSourceUrl, isSafeMediaStreamUrl } from "./readerModels";
import { formatChangeByteSize } from "./readerStore";
import type { ReaderDiffContent, ReaderFileContent, ReaderImageDiffSide } from "./readerTypes";

/*
 * 文件阅读器图片/音视频预览与变更页图片前后对比（对齐 I-09 / I-10 / I-11 / V-07 / V-08）：
 * - 已彻底移除旧 ContainerDialog 白框图片/视频弹窗与棋盘格底纹，全站统一复用 SharedImageLightbox / SharedVideoLightbox；
 * - 放行经 safeInlineImageSource 静默 XML 净化后的安全工作区 SVG 与 ICO；
 * - 所有图片静态展示区均绑定 useImageContextMenu 右键「复制图片」。
 */

export {
  IMAGE_PREVIEW_LOAD_DELAY_MS,
  MEDIA_LOAD_TIMEOUT_MS,
  SharedImageLightbox,
  type SharedImageLightboxProps,
  SharedVideoLightbox,
  type SharedVideoLightboxProps,
  UnavailableFileCard,
  type UnavailableFileCardProps,
  VIDEO_PREVIEW_LOADING_DELAY_MS,
  closeActiveMediaPreviews,
};

/* ---------- 1. 文件页静态图片预览（I-09 / I-10） ---------- */
// 用户要求文件页内图片仅作静态完整展示、禁止页内滚动与滚轮缩放；点击图片后复用现有图片预览弹窗（#image-preview-dialog），
// PC 端弹窗覆盖整个 Harness 可视区域并完整展示图片，右键继续保留“复制图片”。（LP-0746 按 6072e9be6 恢复）

export interface ImageFilePreviewerProps {
  readonly filePath: string;
  readonly fileData: ReaderFileContent;
  readonly visible?: boolean;
  readonly sourceOwner?: string;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly onInvalidate?: (status: number) => void;
  readonly onOpenInDefaultApp?: (path: string) => void;
  readonly onDownloadFile?: (path: string) => void;
}

export function ImageFilePreviewer({
  filePath,
  fileData,
  visible = true,
  sourceOwner,
  isDesktopClient = false,
  isAndroidContainer = false,
  onInvalidate,
  onOpenInDefaultApp,
  onDownloadFile,
}: ImageFilePreviewerProps) {
  // 对齐 I-10：工作区文件图片预览经静态 SVG XML 净化后放行安全 SVG 与 ICO
  const rawSource = fileData.imageUrl || fileData.dataUrl || "";
  const safeSrc = isSafeImageSourceUrl(rawSource, undefined, { allowSvg: true }) ? rawSource.trim() : null;
  const imgRef = useRef<HTMLImageElement | null>(null);
  const headCtrlRef = useRef<AbortController | null>(null);

  const [retrySeq, setRetrySeq] = useState(0);
  const sourceResetKey = `${rawSource}::${fileData.width ?? ""}::${fileData.height ?? ""}::${retrySeq}`;
  const fallbackNaturalSize = fileData.width && fileData.height ? { w: fileData.width, h: fileData.height } : null;
  const [loadState, setLoadState] = useState<{
    key: string;
    status: "loading" | "ready" | "error";
    errorMessage: string;
    naturalSize: { w: number; h: number } | null;
  }>(() => ({
    key: sourceResetKey,
    status: "loading",
    errorMessage: "",
    naturalSize: fallbackNaturalSize,
  }));
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const isCurrentLoadState = loadState.key === sourceResetKey;
  const status = isCurrentLoadState ? loadState.status : "loading";
  const errorMessage = isCurrentLoadState ? loadState.errorMessage : "";
  const naturalSize = isCurrentLoadState ? loadState.naturalSize : fallbackNaturalSize;

  const imageContextMenu = useImageContextMenu({
    isDesktopClient,
    isAndroidContainer,
    ariaLabel: "图片操作",
  });

  useEffect(() => {
    headCtrlRef.current?.abort();
    return () => {
      headCtrlRef.current?.abort();
    };
  }, [sourceResetKey]);

  useEffect(() => {
    if (!visible) {
      setLightboxOpen(false);
      imageContextMenu.close();
    }
  }, [imageContextMenu.close, visible]);

  // 缓存命中快速就绪检测
  useEffect(() => {
    const img = imgRef.current;
    if (!safeSrc || status !== "loading" || !img || !img.complete) return;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      setLoadState({
        key: sourceResetKey,
        status: "ready",
        errorMessage: "",
        naturalSize: { w: img.naturalWidth, h: img.naturalHeight },
      });
    }
  }, [safeSrc, sourceResetKey, status]);

  // 按 6072e9be6 恢复（LP-0746）：旧位置 assets/harness/file-preview.js:307-334，HEAD 401/403/404/409/410 通知外层失效并清缓存
  const handleImageError = useCallback(async () => {
    const reqKey = sourceResetKey;
    setLightboxOpen(false);
    if (safeSrc && !safeSrc.startsWith("data:")) {
      headCtrlRef.current?.abort();
      const ctrl = new AbortController();
      headCtrlRef.current = ctrl;
      try {
        const reply = await fetch(safeSrc, {
          method: "HEAD",
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted) return;
        if ([401, 403, 404, 409, 410].includes(reply.status)) {
          if (onInvalidate) {
            onInvalidate(reply.status);
            return;
          }
          setLoadState({
            key: reqKey,
            status: "error",
            // 按 6072e9be6 恢复（LP-0765）：旧位置 assets/harness/session-files.js:1986
            errorMessage: reply.status === 401 || reply.status === 403 ? "文件访问授权已失效" : "文件已变化或不可用，请重新打开",
            naturalSize: fallbackNaturalSize,
          });
          return;
        }
      } catch {
        if (ctrl.signal.aborted) return;
      }
    }
    setLoadState({
      key: reqKey,
      status: "error",
      errorMessage: "图片载入失败，请检查线路后重试。",
      naturalSize: fallbackNaturalSize,
    });
  }, [fallbackNaturalSize, onInvalidate, safeSrc, sourceResetKey]);

  if (!safeSrc) {
    return (
      <StateStage className="px-4">
        {/* 按 6072e9be6 恢复（LP-0765）：旧位置 assets/harness/session-files.js:2168 */}
        <StateBlock
          kind="permission"
          title="图片预览数据无效，请刷新后重试。"
          description="图片预览仅允许安全的图片 Data URL（含安全静态 SVG / ICO）或同源受控路径。"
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

  // 写入自然宽高与纵横比，配合 container-type: size 的 100cqw/100cqh 让无显式宽高的 SVG 不塌陷、大图完整适配且小图不放大（I-09）
  const imgStyle = (
    naturalSize && naturalSize.w > 0 && naturalSize.h > 0
      ? {
          "--file-image-width": `${naturalSize.w}px`,
          "--file-image-ratio": String(naturalSize.w / naturalSize.h),
          width: "min(var(--file-image-width, 100cqw), 100cqw, calc(100cqh * var(--file-image-ratio, 1)))",
          aspectRatio: "var(--file-image-ratio, auto)",
        }
      : {
          width: "min(100cqw, 100cqh)",
        }
  ) as CSSProperties;

  return (
    <div className="file-preview-stage relative flex min-h-0 min-w-0 w-full flex-1 flex-col overflow-hidden" data-reader-preview="image">
      {status === "error" ? (
        <StateStage className="px-4">
          <StateBlock
            kind="error"
            title="图片载入失败"
            description={errorMessage || "图片载入失败，请检查线路后重试。"}
            actions={
              <>
                <Button variant="secondary" size="sm" onClick={() => setRetrySeq(n => n + 1)}>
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
        <>
          {status === "loading" ? (
            <p role="status" className="file-preview-status my-auto px-4 py-3 text-center text-[length:var(--control-font-size-sm,12px)] text-muted">
              {errorMessage || "正在加载图片…"}
            </p>
          ) : null}

          {/* 用户要求文件页内图片不铺棋盘格、不加多余 28px 顶条，仅静态完整展示；点击复用全站唯一共享缩放灯箱，右键支持“复制图片” */}
          {/* 按 v0.1.3 基线还原（UIP-0308）：图片加载中以 hidden（display: none）隐藏 .file-image-viewport，避免 Tailwind flex 覆盖原生 hidden 属性导致占位文案与图片框同流并存及解码后垂直上跳；就绪后切回 flex 居中展示（桌面与手机整页预览共用） */}
          <div
            hidden={status !== "ready"}
            style={{ containerType: "size" }}
            className={cn(
              "file-image-viewport min-h-0 min-w-0 w-full flex-1 items-center justify-center overflow-hidden p-3",
              status === "ready" ? "flex" : "hidden",
            )}
          >
            <button
              type="button"
              aria-haspopup="dialog"
              aria-label={filePath ? `放大查看图片：${filePath}` : "放大查看图片"}
              title={filePath ? `点击查看图片：${filePath}` : "点击查看图片"}
              onClick={() => {
                if (status !== "ready") return;
                setLightboxOpen(true);
              }}
              onContextMenu={event => {
                imageContextMenu.openForImage(event, () => {
                  const node = imgRef.current;
                  if (node) {
                    (node as HTMLImageElement & { originalImageSource?: string }).originalImageSource = safeSrc;
                    return node;
                  }
                  return { originalImageSource: safeSrc, src: safeSrc };
                });
              }}
              className="file-image-trigger elves-focus-ring flex max-h-full max-w-full min-h-0 min-w-0 cursor-zoom-in items-center justify-center overflow-hidden rounded-[6px] border-0 bg-transparent p-0"
            >
              <img
                ref={imgRef}
                key={`${safeSrc}::${retrySeq}`}
                src={safeSrc}
                data-original-src={safeSrc}
                alt={filePath}
                draggable={false}
                decoding="async"
                style={imgStyle}
                onLoad={event => {
                  const img = event.currentTarget;
                  // 按 6072e9be6 恢复（LP-0746）：旧位置 assets/harness/file-preview.js:295-299，0x0 尺寸拦截保持隐藏视口并提示重新打开
                  if (!img.naturalWidth || !img.naturalHeight) {
                    setLoadState({
                      key: sourceResetKey,
                      status: "loading",
                      errorMessage: "无法确认图片尺寸，请重新打开文件。",
                      naturalSize: null,
                    });
                    return;
                  }
                  setLoadState({
                    key: sourceResetKey,
                    status: "ready",
                    errorMessage: "",
                    naturalSize: { w: img.naturalWidth, h: img.naturalHeight },
                  });
                }}
                onError={() => {
                  void handleImageError();
                }}
                className="file-image-preview block h-auto max-h-full max-w-full select-none object-contain"
              />
            </button>
          </div>
        </>
      )}

      {imageContextMenu.contextMenuNode}

      <SharedImageLightbox
        open={lightboxOpen && visible}
        onOpenChange={setLightboxOpen}
        src={safeSrc}
        originalSrc={safeSrc}
        alt={filePath}
        sourceOwner={sourceOwner}
        allowSvg
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
      />
    </div>
  );
}

/* ---------- 2. 音视频流式播放（V-07 / V-08） ---------- */

export interface MediaFilePreviewerProps {
  readonly filePath: string;
  readonly kind: "audio" | "video";
  readonly fileData: ReaderFileContent;
  readonly visible?: boolean;
  readonly onInvalidate?: (status: number) => void;
  readonly onOpenVideoPreview?: (payload: { src: string; poster?: string; title: string; initialTime: number; autoplay: boolean }) => void;
  readonly onOpenInDefaultApp?: (path: string) => void;
  readonly onDownloadFile?: (path: string) => void;
}

// 按 6072e9be6 恢复（LP-0747 / LP-0750 / LP-0751）：旧位置 assets/harness/file-preview.js:380-515,1039-1152，音频复用 HEAD 探活、进度记忆、stalled 守卫与不重置 15s 超时
function FileAudioPlayer({
  filePath,
  mediaUrl,
  fileVersion,
  visible,
  onInvalidate,
}: {
  readonly filePath: string;
  readonly mediaUrl: string;
  readonly fileVersion?: string;
  readonly visible: boolean;
  readonly onInvalidate?: (status: number) => void;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const probeCtrlRef = useRef<AbortController | null>(null);
  const rememberedTimeRef = useRef(0);
  const retiredRef = useRef(false);
  const suspendedRef = useRef(false);
  const overlayKindRef = useRef<"none" | "loading" | "error">("none");
  const [retrySeq, setRetrySeq] = useState(0);
  const [overlay, setOverlay] = useState<{ kind: "none" | "loading" | "error"; message: string }>({ kind: "none", message: "" });
  const delayRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setOverlayState = useCallback((next: { kind: "none" | "loading" | "error"; message: string }) => {
    overlayKindRef.current = next.kind;
    setOverlay(next);
  }, []);

  const clearTimers = useCallback(() => {
    if (delayRef.current !== null) clearTimeout(delayRef.current);
    if (timeoutRef.current !== null) clearTimeout(timeoutRef.current);
    delayRef.current = null;
    timeoutRef.current = null;
  }, []);

  const remember = useCallback((target?: HTMLAudioElement | null) => {
    const el = target ?? audioRef.current;
    if (!el || !el.readyState || !Number.isFinite(el.currentTime)) return;
    rememberedTimeRef.current = el.ended ? 0 : el.currentTime;
  }, []);

  const suspendAudio = useCallback(() => {
    const el = audioRef.current;
    if (!suspendedRef.current) remember(el);
    suspendedRef.current = true;
    probeCtrlRef.current?.abort();
    clearTimers();
    setOverlayState({ kind: "none", message: "" });
    releaseVideoElement(el as unknown as HTMLVideoElement | null);
  }, [clearTimers, remember, setOverlayState]);

  const onBufferWait = useCallback(
    (target?: HTMLAudioElement | null) => {
      const el = target ?? audioRef.current;
      if (retiredRef.current || suspendedRef.current || !el || el.paused || overlayKindRef.current === "error") return;
      if (overlayKindRef.current !== "loading" && delayRef.current === null) {
        delayRef.current = setTimeout(() => {
          delayRef.current = null;
          const current = audioRef.current ?? el;
          if (retiredRef.current || suspendedRef.current || !current || current.paused || overlayKindRef.current === "error" || current.readyState >= 3) {
            return;
          }
          setOverlayState({ kind: "loading", message: "正在加载…" });
        }, VIDEO_PREVIEW_LOADING_DELAY_MS);
      }
      // 不因重复 waiting/stalled 重置 15s 超时起点（LP-0751）
      if (timeoutRef.current === null) {
        timeoutRef.current = setTimeout(() => {
          timeoutRef.current = null;
          const current = audioRef.current ?? el;
          if (retiredRef.current || suspendedRef.current || !current || current.paused) return;
          current.pause();
          setOverlayState({ kind: "error", message: "播放暂时中断，请检查线路后重试。" });
        }, MEDIA_LOAD_TIMEOUT_MS);
      }
    },
    [setOverlayState],
  );

  useEffect(() => {
    retiredRef.current = false;
    const el = audioRef.current as (HTMLAudioElement & { disableRemotePlayback?: boolean }) | null;
    if (el) el.disableRemotePlayback = true;
    return () => {
      retiredRef.current = true;
    };
  }, []);

  useEffect(() => {
    rememberedTimeRef.current = 0;
    setOverlayState({ kind: "none", message: "" });
  }, [fileVersion, mediaUrl]);

  useEffect(() => {
    const docHidden = typeof document !== "undefined" && document.hidden;
    if (!visible || docHidden) {
      suspendAudio();
    } else {
      suspendedRef.current = false;
    }
    return () => {
      suspendAudio();
    };
  }, [suspendAudio, visible]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (retiredRef.current) return;
      if (typeof document !== "undefined" && document.hidden) {
        suspendAudio();
      } else if (visible && suspendedRef.current) {
        suspendedRef.current = false;
        const el = audioRef.current;
        if (el && el.getAttribute("src") !== mediaUrl) {
          el.src = mediaUrl;
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [mediaUrl, suspendAudio, visible]);

  return (
    <div className="file-media-viewport relative grid min-h-0 flex-1 place-items-center overflow-hidden p-4" data-reader-preview="audio">
      <div className="relative flex w-full max-w-[480px] flex-col gap-3 rounded-[10px] border border-line bg-side p-4">
        <div className="flex items-center gap-2 text-[length:var(--control-font-size-md,13px)] font-medium text-fg">
          <Icon name="play" size={16} className="text-accent-solid" />
          <span className="min-w-0 flex-1 truncate">{filePath}</span>
        </div>
        <audio
          key={`${mediaUrl}:${retrySeq}`}
          ref={audioRef}
          tabIndex={0}
          controls
          preload="none"
          controlsList="nodownload noremoteplayback"
          aria-label={`音频：${filePath}`}
          src={visible ? mediaUrl : undefined}
          onContextMenu={event => event.preventDefault()}
          onLoadedMetadata={event => {
            const el = event.currentTarget;
            if (retiredRef.current || suspendedRef.current) return;
            if (rememberedTimeRef.current > 0) {
              const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : rememberedTimeRef.current;
              el.currentTime = Math.min(rememberedTimeRef.current, dur);
            }
          }}
          onPlay={() => {
            const isVisible = visible && (typeof document === "undefined" || !document.hidden);
            if (!isVisible) {
              suspendAudio();
              return;
            }
            if (overlayKindRef.current === "error") setOverlayState({ kind: "none", message: "" });
          }}
          onWaiting={event => onBufferWait(event.currentTarget)}
          onStalled={event => {
            if (event.currentTarget.readyState >= 3) return;
            onBufferWait(event.currentTarget);
          }}
          onCanPlay={event => {
            if (event.currentTarget.readyState >= 3) {
              clearTimers();
              if (overlayKindRef.current === "loading") setOverlayState({ kind: "none", message: "" });
            }
          }}
          onPlaying={() => {
            clearTimers();
            setOverlayState({ kind: "none", message: "" });
          }}
          onTimeUpdate={event => {
            const el = event.currentTarget;
            if ((overlayKindRef.current === "loading" || delayRef.current !== null || timeoutRef.current !== null) && el.readyState >= 3) {
              clearTimers();
              if (overlayKindRef.current === "loading") setOverlayState({ kind: "none", message: "" });
            }
            remember(el);
          }}
          onPause={event => {
            clearTimers();
            remember(event.currentTarget);
            if (overlayKindRef.current === "loading") setOverlayState({ kind: "none", message: "" });
          }}
          onEnded={() => {
            clearTimers();
            rememberedTimeRef.current = 0;
            if (overlayKindRef.current === "loading") setOverlayState({ kind: "none", message: "" });
          }}
          onError={event => {
            const el = event.currentTarget;
            if (retiredRef.current || suspendedRef.current || !el.getAttribute("src")) return;
            remember(el);
            clearTimers();
            probeCtrlRef.current?.abort();
            const ctrl = new AbortController();
            probeCtrlRef.current = ctrl;
            void probeWorkspaceMediaHead(mediaUrl, el.error?.code, ctrl.signal).then(result => {
              if (!result || retiredRef.current) return;
              if (result.kind === "invalidate") {
                suspendAudio();
                if (onInvalidate) {
                  onInvalidate(result.status);
                  return;
                }
                setOverlayState({
                  kind: "error",
                  // 按 6072e9be6 恢复（LP-0765）：旧位置 assets/harness/session-files.js:1986
                  message: result.status === 401 || result.status === 403 ? "文件访问授权已失效" : "文件已变化或不可用，请重新打开",
                });
                return;
              }
              setOverlayState({ kind: "error", message: result.reason });
            });
          }}
          className="file-audio-player block w-full"
        />
        {overlay.kind === "loading" ? (
          <div role="status" className="pointer-events-none flex items-center justify-center gap-2 text-[0.85714rem] text-muted">
            <Spinner size={14} />
            <span>{overlay.message}</span>
          </div>
        ) : overlay.kind === "error" ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 rounded-[6px] border border-line bg-bg px-3 py-1.5 text-[0.85714rem] text-danger-text"
          >
            <span>{overlay.message}</span>
            <Button
              variant="secondary"
              size="sm"
              compact
              onClick={() => {
                audioRef.current?.focus?.({ preventScroll: true });
                setOverlayState({ kind: "none", message: "" });
                setRetrySeq(n => n + 1);
                const el = audioRef.current;
                if (el) {
                  suspendedRef.current = false;
                  void startMediaPlayback(el, {
                    isRetired: () => retiredRef.current,
                    isSuspended: () => suspendedRef.current,
                    onFailure: reason => setOverlayState({ kind: "error", message: reason }),
                  });
                }
              }}
            >
              重试
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function MediaFilePreviewer({
  filePath,
  kind,
  fileData,
  visible = true,
  onInvalidate,
  onOpenVideoPreview,
  onOpenInDefaultApp,
}: MediaFilePreviewerProps) {
  const safeMediaUrl = isSafeMediaStreamUrl(fileData.mediaUrl) ? fileData.mediaUrl?.trim() : null;
  const safePosterUrl = fileData.posterUrl && isSafeImageSourceUrl(fileData.posterUrl) ? fileData.posterUrl.trim() : undefined;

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

  if (kind === "video") {
    return (
      <FileVideoPreviewer
        filePath={filePath}
        mediaUrl={safeMediaUrl}
        posterUrl={safePosterUrl}
        durationHint={fileData.duration}
        widthHint={fileData.width}
        heightHint={fileData.height}
        visible={visible}
        onInvalidate={onInvalidate}
        onOpenVideoPreview={onOpenVideoPreview}
      />
    );
  }

  return <FileAudioPlayer filePath={filePath} mediaUrl={safeMediaUrl} fileVersion={fileData.fileVersion} visible={visible} onInvalidate={onInvalidate} />;
}

/* ---------- 3. 变更页图片前后并排对比视图（I-10 / I-11） ---------- */

function resolveImageSideSrc(side: ReaderImageDiffSide | null | undefined): string | null {
  if (!side || !side.exists) return null;
  const candidate = side.dataUrl || side.url || "";
  // 对齐 I-10：变更页图片对比同步经安全静态 SVG 净化后放行安全 SVG 与 ICO
  return isSafeImageSourceUrl(candidate, undefined, { allowSvg: true }) ? candidate.trim() : null;
}

export interface ImageDiffPreviewerProps {
  readonly filePath: string;
  readonly diffData: ReaderDiffContent;
  readonly visible?: boolean;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
}

export function ImageDiffPreviewer({ filePath, diffData, visible = true, isDesktopClient = false, isAndroidContainer = false }: ImageDiffPreviewerProps) {
  const [decodeErrors, setDecodeErrors] = useState<{ before?: boolean; after?: boolean }>({});
  const [lightboxState, setLightboxState] = useState<{ open: boolean; src: string; label: string }>({
    open: false,
    src: "",
    label: "",
  });

  const imageContextMenu = useImageContextMenu({
    isDesktopClient,
    isAndroidContainer,
    ariaLabel: "图片操作",
  });

  useEffect(() => {
    setDecodeErrors({});
  }, [filePath, diffData.before?.dataUrl, diffData.before?.url, diffData.after?.dataUrl, diffData.after?.url]);

  useEffect(() => {
    if (!visible) {
      setLightboxState(prev => (prev.open ? { ...prev, open: false } : prev));
      imageContextMenu.close();
    }
  }, [imageContextMenu.close, visible]);

  const beforeSrc = resolveImageSideSrc(diffData.before);
  const afterSrc = resolveImageSideSrc(diffData.after);

  const renderCard = (sideKey: "before" | "after", heading: string, side: ReaderImageDiffSide | null | undefined, src: string | null) => {
    const failed = Boolean(decodeErrors[sideKey]);
    // 按 6072e9be6 恢复（LP-0776）：旧位置 assets/harness/session-tools/changes-protocol.js:46-49，非有限 size 展示「大小未知」
    const meta = [
      side?.mime || null,
      side?.exists ? formatChangeByteSize(side.size) : null,
      side?.width && side?.height ? `${side.width}×${side.height}` : null,
    ]
      .filter(Boolean)
      .join(" · ");

    return (
      <figure
        key={sideKey}
        data-image-diff-side={sideKey}
        className="session-tools-image-card m-0 flex min-w-0 flex-col items-center gap-2 rounded-[8px] border border-line bg-transparent p-3"
      >
        <figcaption className="w-full text-left text-[0.85714rem] font-medium text-fg-secondary">{heading}</figcaption>
        {/* 按 6072e9be6 恢复（LP-0781）：旧位置 assets/harness/session-tools/changes-views.js:485,507 */}
        <div className="flex min-h-[160px] w-full flex-1 items-center justify-center">
          {side?.exists === false ? (
            <span className="text-[0.85714rem] text-muted">此侧不存在文件</span>
          ) : failed ? (
            <span role="alert" className="text-center text-[0.85714rem] text-muted">
              图片无法解码，请刷新后重试。
            </span>
          ) : src ? (
            <button
              type="button"
              aria-haspopup="dialog"
              aria-label={`放大查看${heading}：${filePath}`}
              onClick={() => setLightboxState({ open: true, src, label: `${filePath} · ${heading}` })}
              onContextMenu={event => {
                const imgEl = event.currentTarget.querySelector("img");
                imageContextMenu.openForImage(event, () => {
                  if (imgEl) {
                    (imgEl as HTMLImageElement & { originalImageSource?: string }).originalImageSource = src;
                    return imgEl;
                  }
                  return { originalImageSource: src, src };
                });
              }}
              className="file-image-trigger elves-focus-ring inline-flex max-w-full cursor-zoom-in items-center justify-center border-0 bg-transparent p-0"
            >
              <img
                src={src}
                data-original-src={src}
                alt={`${filePath} · ${heading}`}
                draggable={false}
                onError={() => setDecodeErrors(prev => ({ ...prev, [sideKey]: true }))}
                className="max-h-[420px] max-w-full rounded-[4px] object-contain"
              />
            </button>
          ) : (
            <span className="text-[0.85714rem] text-muted">图片预览不可用，可能超出读取大小限制。</span>
          )}
        </div>
        <small className="w-full truncate text-center font-mono text-[0.78571rem] text-muted tabular-nums">
          {side?.exists === false ? "此侧不存在文件" : meta || "图片"}
        </small>
      </figure>
    );
  };

  // 对齐 I-11 & 6072e9be6:changes-views.js:475-514：去掉多余顶部提示条、Segmented 切换与棋盘格，直接双栏并排（窄屏单列）
  return (
    <div className="min-h-0 flex-1 overflow-auto py-2" data-reader-preview="image-diff">
      <div className="session-tools-image-diff session-tools-image-comparison grid grid-cols-2 gap-[10px] px-[14px] max-[520px]:grid-cols-1">
        {renderCard("before", "修改前", diffData.before, beforeSrc)}
        {renderCard("after", "修改后", diffData.after, afterSrc)}
      </div>

      {imageContextMenu.contextMenuNode}

      <SharedImageLightbox
        open={lightboxState.open && visible}
        onOpenChange={open => setLightboxState(prev => ({ ...prev, open }))}
        src={lightboxState.src}
        originalSrc={lightboxState.src}
        alt={lightboxState.label}
        allowSvg
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
      />
    </div>
  );
}
