import { Badge, Button, ContainerDialog, Icon, Spinner, StateBlock, StateStage } from "@elves/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatByteSize } from "../../../../../assets/harness/format.js";
import { type TextWindowNavigationState, isSafeMediaStreamUrl } from "./readerModels";
import type { ReaderFileContent, ReaderFileFormatRequest, ReaderFileWindowRequest } from "./readerTypes";

/*
 * 媒体弹窗互斥协调、视频全屏弹窗（#video-preview-dialog）、大文件分窗导航与不可预览降级卡。
 */

export const IMAGE_PREVIEW_LOAD_DELAY_MS = 150;
export const MEDIA_LOAD_TIMEOUT_MS = 15_000;

export const activeMediaDialogClosers = new Set<() => void>();

/**
 * 互斥关闭全部在途媒体弹窗（图片灯箱与视频全屏弹窗）：
 * 用户要求图片、视频与流程图查看共用同一个顶层媒体预览容器（PC 同文档侧边标签与独立预览窗直接复用），
 * 打开新预览前按 [open] 互斥关闭全部在途媒体弹窗并收起旧弹层。
 */
export function closeActiveMediaPreviews(except?: () => void): void {
  for (const closer of [...activeMediaDialogClosers]) {
    if (closer === except) continue;
    try {
      closer();
    } catch {}
  }
  if (typeof document !== "undefined") {
    for (const dlg of document.querySelectorAll<HTMLDialogElement>("dialog#image-preview-dialog[open], dialog#video-preview-dialog[open]")) {
      try {
        dlg.close();
      } catch {}
    }
  }
}

/* ---------- 1. 大文件分窗导航条 ---------- */

export interface TextWindowToolbarProps {
  readonly navigation: TextWindowNavigationState;
  readonly loading?: boolean;
  readonly onLoadWindow?: (request: ReaderFileWindowRequest) => void;
}

export function TextWindowToolbar({ navigation, loading = false, onLoadWindow }: TextWindowToolbarProps) {
  if (!navigation.enabled) return null;
  return (
    <div
      data-reader-text-window-bar="true"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-side/70 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-fg-secondary"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Badge variant="warning" size="sm">
          分窗预览
        </Badge>
        <span className="truncate font-mono tabular-nums" title={navigation.rangeLabel}>
          {navigation.rangeLabel}
        </span>
        <span className="text-muted tabular-nums">({navigation.progressPercent}%)</span>
      </div>

      {onLoadWindow ? (
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="secondary"
            size="sm"
            compact
            disabled={loading || !navigation.canHead}
            onClick={() => onLoadWindow({ direction: "head" })}
            className="h-6 min-h-6 min-w-0 px-2 text-[length:var(--menu-description-font-size,11px)]"
          >
            开头
          </Button>
          <Button
            variant="secondary"
            size="sm"
            compact
            disabled={loading || !navigation.canPrev}
            onClick={() => onLoadWindow({ direction: "prev", offset: navigation.start })}
            className="h-6 min-h-6 min-w-0 px-2 text-[length:var(--menu-description-font-size,11px)]"
          >
            加载上一段
          </Button>
          <Button
            variant="secondary"
            size="sm"
            compact
            disabled={loading || !navigation.canNext}
            onClick={() => onLoadWindow({ direction: "next", offset: navigation.end })}
            className="h-6 min-h-6 min-w-0 px-2 text-[length:var(--menu-description-font-size,11px)]"
          >
            加载下一段
          </Button>
          <Button
            variant="secondary"
            size="sm"
            compact
            disabled={loading || !navigation.canTail}
            onClick={() => onLoadWindow({ direction: "tail" })}
            className="h-6 min-h-6 min-w-0 px-2 text-[length:var(--menu-description-font-size,11px)]"
          >
            跳至末尾
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/* ---------- 2. 视频全屏弹窗（#video-preview-dialog，方案 A 画面内浮层） ---------- */

export interface VideoLightboxDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean, resumeTime?: number) => void;
  readonly src: string;
  readonly poster?: string;
  readonly title: string;
  readonly initialTime?: number;
  readonly autoplay?: boolean;
  readonly loadDelayMs?: number;
  readonly loadTimeoutMs?: number;
}

export function VideoLightboxDialog({
  open,
  onOpenChange,
  src,
  poster,
  title,
  initialTime = 0,
  autoplay = false,
  loadDelayMs = IMAGE_PREVIEW_LOAD_DELAY_MS,
  loadTimeoutMs = MEDIA_LOAD_TIMEOUT_MS,
}: VideoLightboxDialogProps) {
  const safeSrc = isSafeMediaStreamUrl(src) ? src.trim() : null;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingSeekRef = useRef<number | null>(initialTime > 0 ? initialTime : null);
  const [overlay, setOverlay] = useState<{ kind: "none" | "loading" | "error"; message: string }>({ kind: "none", message: "" });
  const delayRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryBtnRef = useRef<HTMLButtonElement | null>(null);
  const closeSelfRef = useRef<() => void>(() => {});

  const clearTimers = useCallback(() => {
    if (delayRef.current) clearTimeout(delayRef.current);
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    delayRef.current = null;
    timeoutRef.current = null;
  }, []);

  const handleClose = useCallback(() => {
    clearTimers();
    const el = videoRef.current;
    const resumeTime = pendingSeekRef.current ?? (el && Number.isFinite(el.currentTime) ? el.currentTime : initialTime);
    el?.pause();
    onOpenChange(false, resumeTime);
  }, [clearTimers, initialTime, onOpenChange]);
  closeSelfRef.current = handleClose;

  useEffect(() => {
    if (!open || !safeSrc) {
      clearTimers();
      setOverlay({ kind: "none", message: "" });
      return;
    }
    const closer = () => closeSelfRef.current();
    closeActiveMediaPreviews(closer);
    activeMediaDialogClosers.add(closer);
    pendingSeekRef.current = initialTime > 0 ? initialTime : null;
    setOverlay({ kind: "none", message: "" });
    return () => {
      clearTimers();
      activeMediaDialogClosers.delete(closer);
    };
  }, [clearTimers, initialTime, open, safeSrc]);

  const scheduleLoadingOverlay = useCallback(() => {
    clearTimers();
    delayRef.current = setTimeout(() => {
      setOverlay(prev => (prev.kind === "error" ? prev : { kind: "loading", message: "正在缓冲视频…" }));
    }, loadDelayMs);
    timeoutRef.current = setTimeout(() => {
      setOverlay({ kind: "error", message: "视频加载超时，请重试或检查连接。" });
    }, loadTimeoutMs);
  }, [clearTimers, loadDelayMs, loadTimeoutMs]);

  if (!open || !safeSrc) return null;

  return (
    <ContainerDialog
      open={open}
      onOpenChange={next => {
        if (!next) handleClose();
      }}
      title={title || "视频预览"}
      className="w-[min(92vw,1120px)] max-h-[min(92dvh,860px)]"
      bodyClassName="p-0 overflow-hidden"
    >
      <div
        id="video-preview-dialog"
        data-video-preview-dialog="true"
        className="video-preview-stage relative flex min-h-[360px] flex-1 items-center justify-center bg-black"
      >
        <video
          ref={videoRef}
          src={safeSrc}
          poster={poster}
          controls
          autoPlay={autoplay}
          preload="none"
          playsInline
          disablePictureInPicture
          controlsList="nodownload noremoteplayback"
          onLoadedMetadata={event => {
            const el = event.currentTarget;
            if (pendingSeekRef.current !== null && pendingSeekRef.current > 0) {
              try {
                el.currentTime = pendingSeekRef.current;
                pendingSeekRef.current = null;
              } catch {}
            }
          }}
          onWaiting={scheduleLoadingOverlay}
          onCanPlay={() => {
            clearTimers();
            setOverlay({ kind: "none", message: "" });
          }}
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
            setOverlay({ kind: "error", message: "视频解码失败或连接中断。" });
          }}
          className="max-h-[78dvh] max-w-full"
        />

        {overlay.kind === "loading" ? (
          <div role="status" className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/45">
            <div className="flex items-center gap-2 rounded-full bg-bg/95 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-fg shadow-sm">
              <Spinner size={14} />
              <span>{overlay.message}</span>
            </div>
          </div>
        ) : overlay.kind === "error" ? (
          <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/65 p-4 text-center">
            <span className="text-[length:var(--control-font-size-sm,12px)] text-white">{overlay.message}</span>
            <Button
              ref={retryBtnRef}
              variant="secondary"
              size="sm"
              onClick={() => {
                setOverlay({ kind: "none", message: "" });
                videoRef.current?.load();
                void videoRef.current?.play().catch(() => {});
              }}
            >
              重试
            </Button>
          </div>
        ) : null}
      </div>
    </ContainerDialog>
  );
}

/* ---------- 3. 不可预览 / 二进制 / 超大文件降级卡 ---------- */

export interface UnavailableFileCardProps {
  readonly filePath: string;
  readonly fileData: ReaderFileContent;
  readonly onOpenInDefaultApp?: (path: string) => void;
  readonly onDownloadFile?: (path: string) => void;
  readonly onRequestFormat?: (request: ReaderFileFormatRequest) => void;
}

export function UnavailableFileCard({ filePath, fileData, onOpenInDefaultApp, onDownloadFile, onRequestFormat }: UnavailableFileCardProps) {
  const extMatch = /\.([a-z0-9]{1,8})$/i.exec(filePath || fileData.path || "");
  const format = (fileData.format || extMatch?.[1] || "FILE").toUpperCase();
  const reason =
    fileData.unavailableReason?.trim() ||
    (fileData.binary ? `当前文件为二进制格式（${format}），暂不支持文本预览。` : `当前暂不支持 ${format} 格式的内容预览。`);
  const sizeHint = typeof fileData.size === "number" ? `文件大小：${formatByteSize(fileData.size)}。` : "";
  const extraHint = fileData.unavailableHint?.trim() || "";
  const fullDesc = [reason, sizeHint, extraHint].filter(Boolean).join(" ");

  return (
    <StateStage className="px-4" data-reader-preview="unavailable">
      <StateBlock
        kind="empty"
        icon={
          <span className="font-mono text-[length:var(--menu-description-font-size,11px)] font-semibold uppercase tracking-tight text-fg-secondary">
            {format.slice(0, 5)}
          </span>
        }
        title="暂不支持预览此文件"
        description={fullDesc}
        actions={
          <>
            {fileData.pdfTextAvailable && onRequestFormat ? (
              <Button variant="secondary" size="sm" onClick={() => onRequestFormat({ representation: "text" })}>
                提取文字
              </Button>
            ) : null}
            {fileData.tableTextAvailable && onRequestFormat ? (
              <Button variant="secondary" size="sm" onClick={() => onRequestFormat({ representation: "text" })}>
                按文本查看
              </Button>
            ) : null}
            {onOpenInDefaultApp ? (
              <Button variant="primary" size="sm" leadingIcon={<Icon name="externalLink" size={14} />} onClick={() => onOpenInDefaultApp(filePath)}>
                在本地默认应用打开
              </Button>
            ) : null}
            {onDownloadFile ? (
              <Button variant="secondary" size="sm" leadingIcon={<Icon name="arrowDown" size={14} />} onClick={() => onDownloadFile(filePath)}>
                下载
              </Button>
            ) : null}
          </>
        }
      />
    </StateStage>
  );
}
