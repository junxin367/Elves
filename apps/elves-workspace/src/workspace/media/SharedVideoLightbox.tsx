// 全站唯一共享透明全屏视频灯箱（底座 B，对齐 6072e9be6:attachments.js:298-840 & V-05/V-06）：
// - 唯一原生 <dialog id="video-preview-dialog" class="image-preview-dialog video-preview-dialog">，遮罩 #000b，无白框、无原生 controls；
// - 画面容器 .video-preview-stage 与下方自绘 3 控件栏（play/pause + range + time）经 fitMediaPreview 严格等宽等比铺满；
// - 延迟取流（autoplay=false 打开不设 src）、方案 A（180ms 缓冲胶囊/15s 超时/多线路自动切源/错误重试卡）、
//   方案 C（.is-no-poster 斜纹暗底 + 54×54 播放钮 + 胶片图标“无首帧封面”）；
// - 监听 visibilitychange 暂停，pagehide / 关闭 / 卸载 / 互斥强制调 releaseVideoElement 释放 Range 连接并回调 onClose(lastTime)。

import { Icon, Spinner, cn } from "@elves/ui";
import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { formatMediaTime } from "../../../../../assets/harness/format.js";
import { MEDIA_LOAD_TIMEOUT_MS, VIDEO_PREVIEW_LOADING_DELAY_MS } from "./activeMediaRegistry";
import { type MediaPreviewDimensions, bindMediaPreviewDismiss, fitMediaPreview } from "./mediaPreviewDismiss";
import { useSharedVideoController } from "./useSharedVideoController";

export interface SharedVideoLightboxProps {
  readonly open: boolean;
  readonly src: string;
  readonly poster?: string;
  readonly title?: string;
  readonly candidates?: readonly string[];
  readonly autoplay?: boolean;
  readonly initialTime?: number;
  readonly dimensions?: MediaPreviewDimensions | null;
  readonly loadDelayMs?: number;
  readonly loadTimeoutMs?: number;
  readonly onProbeFailure?: (errorCode?: number) => Promise<string | null | undefined>;
  readonly onClose: (lastTime?: number) => void;
}

function openNativeModalDialog(dialog: HTMLDialogElement): void {
  if (dialog.open) return;
  if (typeof dialog.showModal === "function") {
    try {
      dialog.showModal();
      return;
    } catch {}
  }
  dialog.setAttribute("open", "");
}

function closeNativeModalDialog(dialog: HTMLDialogElement): void {
  if (!dialog.open && !dialog.hasAttribute("open")) return;
  if (typeof dialog.close === "function") {
    try {
      dialog.close();
      return;
    } catch {}
  }
  dialog.removeAttribute("open");
}

function VideoLightboxOverlays({
  showLoading,
  loadingLabel,
  showError,
  failedMessage,
  showCenterPlayOverlay,
  showNoPosterSurface,
  onStartPlayback,
}: {
  readonly showLoading: boolean;
  readonly loadingLabel: string;
  readonly showError: boolean;
  readonly failedMessage: string;
  readonly showCenterPlayOverlay: boolean;
  readonly showNoPosterSurface: boolean;
  readonly onStartPlayback: () => void;
}) {
  return (
    <>
      {/* 方案 A 画面内毛玻璃缓冲胶囊（180ms 延迟淡入，不挤压画面） */}
      <div
        role="status"
        aria-live="polite"
        aria-hidden={!showLoading}
        className={cn(
          "file-video-loading pointer-events-none absolute left-1/2 top-1/2 z-[2] inline-flex max-w-[calc(100%-24px)] -translate-x-1/2 -translate-y-1/2 items-center justify-center gap-2 rounded-full border border-white/20 bg-[#111318b8] px-3.5 py-2 text-[0.75rem] font-medium leading-[1.2] text-[#f3f4f6] whitespace-nowrap shadow-[0_6px_20px_rgba(0,0,0,0.36)] backdrop-blur-[8px] transition-opacity duration-150",
          showLoading ? "is-visible visible opacity-100" : "invisible opacity-0",
        )}
      >
        <Spinner size={15} className="text-white" />
        <span className="truncate">{loadingLabel}</span>
      </div>

      {/* 方案 A 画面内毛玻璃错误重试卡片 */}
      <div
        role="status"
        aria-live="polite"
        aria-hidden={!showError}
        onClick={event => event.stopPropagation()}
        className={cn(
          "file-video-error absolute inset-0 z-[2] flex items-center justify-center bg-[#111318ad] p-3 backdrop-blur-[4px] transition-opacity duration-150",
          showError ? "is-visible pointer-events-auto visible opacity-100" : "pointer-events-none invisible opacity-0",
        )}
      >
        <div className="file-video-error-card flex max-h-full max-w-[min(280px,100%)] flex-col items-center gap-2.5 overflow-auto rounded-[10px] border border-white/15 bg-[#181a20e0] px-4 py-3.5 text-center text-[#f3f4f6] shadow-[0_8px_24px_rgba(0,0,0,0.42)]">
          {/* 用户要求错误图标与提示文案同行对齐，不再在顶部独占一行。 */}
          <div className="inline-flex min-w-0 items-start justify-center gap-1.5 text-left">
            <span aria-hidden="true" className="inline-flex h-[1.5em] shrink-0 items-center justify-center text-[#f97066]">
              <Icon name="errorCircle" size={16} />
            </span>
            <p className="m-0 text-[0.75rem] leading-[1.5] text-[#e5e7eb] [overflow-wrap:anywhere]">{failedMessage}</p>
          </div>
          <button
            type="button"
            disabled={!showError}
            onClick={event => {
              event.preventDefault();
              event.stopPropagation();
              onStartPlayback();
            }}
            className="file-video-retry inline-flex h-8 min-w-[54px] cursor-pointer items-center justify-center rounded-[6px] border border-white/25 bg-white/12 px-3 text-[0.75rem] font-medium text-white hover:bg-white/22"
          >
            重试
          </button>
        </div>
      </div>

      {/* 方案 C 无首帧封面暗底浮层 + 延迟取流居中 54×54 播放圆钮 */}
      <div
        aria-hidden={!showCenterPlayOverlay}
        className={cn(
          "video-no-poster absolute inset-0 z-[2] flex flex-col items-center justify-center gap-2.5 p-3 transition-opacity duration-150",
          showCenterPlayOverlay ? "is-visible pointer-events-auto visible opacity-100" : "pointer-events-none invisible opacity-0",
        )}
      >
        <button
          type="button"
          disabled={!showCenterPlayOverlay}
          aria-label="播放视频"
          title="播放视频"
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            onStartPlayback();
          }}
          className="file-video-overlay-play video-no-poster-play grid h-[54px] w-[54px] cursor-pointer place-items-center rounded-full border-[1.5px] border-white/45 bg-black/56 pl-[2px] text-white shadow-[0_6px_20px_rgba(0,0,0,0.38)] backdrop-blur-[4px] transition-transform duration-150 hover:scale-105 hover:border-white/70 hover:bg-black/75"
        >
          <Icon name="play" size={22} />
        </button>
        {showNoPosterSurface ? (
          <span className="video-no-poster-chip" aria-hidden="true">
            <Icon name="film" size={12} />
            <span>无首帧封面</span>
          </span>
        ) : null}
      </div>
    </>
  );
}

export function SharedVideoLightbox({
  open,
  src,
  poster,
  title = "视频预览",
  candidates: providedCandidates,
  autoplay = false,
  initialTime = 0,
  dimensions,
  loadDelayMs = VIDEO_PREVIEW_LOADING_DELAY_MS,
  loadTimeoutMs = MEDIA_LOAD_TIMEOUT_MS,
  onProbeFailure,
  onClose,
}: SharedVideoLightboxProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playBtnRef = useRef<HTMLButtonElement | null>(null);
  const layoutHandleRef = useRef<ReturnType<typeof fitMediaPreview> | null>(null);

  const ctrl = useSharedVideoController({
    open,
    src,
    poster,
    candidates: providedCandidates,
    initialTime,
    dimensions,
    loadDelayMs,
    loadTimeoutMs,
    onProbeFailure,
    onClose,
    videoRef,
    layoutHandleRef,
  });

  // 模态 dialog、等比铺满布局（含严格等宽控件栏）与 6px 容差空白关闭
  useLayoutEffect(() => {
    if (!open || ctrl.safeRoutes.length === 0) return;
    const dialog = dialogRef.current;
    const panel = panelRef.current;
    const stage = stageRef.current;
    const controls = controlsRef.current;
    const video = videoRef.current;
    if (!dialog || !panel || !stage || !controls) return;

    openNativeModalDialog(dialog);
    const layout = fitMediaPreview(dialog, panel, stage, () => ctrl.dimsRef.current, { fillAvailable: true, alignedControls: controls });
    layoutHandleRef.current = layout;
    layout.resize();
    const disposeDismiss = bindMediaPreviewDismiss(dialog, video, stage, ctrl.stopAndClose);
    playBtnRef.current?.focus({ preventScroll: true });

    // 仅在文件阅读器全屏续播（autoplay=true）或带暂停定位（initialTime>0）时自动挂载源；普通消息封面严格延迟取流。
    if (autoplay) {
      ctrl.startPlayback();
    } else if (initialTime > 0 && video && ctrl.safeRoutes[0]) {
      ctrl.attemptedSourcesRef.current.add(ctrl.safeRoutes[0]);
      video.preload = "metadata";
      video.src = ctrl.safeRoutes[0];
      video.load();
      ctrl.setHasSource(true);
    }

    return () => {
      disposeDismiss();
      layout.dispose();
      layoutHandleRef.current = null;
      closeNativeModalDialog(dialog);
    };
  }, [autoplay, ctrl.attemptedSourcesRef, ctrl.dimsRef, ctrl.safeRoutes, ctrl.setHasSource, ctrl.startPlayback, ctrl.stopAndClose, initialTime, open]);

  if (!open || ctrl.safeRoutes.length === 0 || typeof document === "undefined") return null;

  const showError = Boolean(ctrl.failedMessage);
  const showLoading = ctrl.loadingVisible && !showError && ctrl.wantsPlayback;
  const showNoPosterSurface = ctrl.posterUnavailable && !ctrl.hasVideoFrame;
  const showCenterPlayOverlay = !showLoading && !showError && !ctrl.wantsPlayback && (showNoPosterSurface || !ctrl.hasVideoFrame);
  const playLabel = ctrl.wantsPlayback ? "暂停视频" : ctrl.ended ? "重播视频" : showError ? "重试播放视频" : "播放视频";

  return createPortal(
    <dialog
      ref={dialogRef}
      id="video-preview-dialog"
      aria-label={`视频预览：${title}`}
      data-video-preview-dialog="true"
      onCancel={event => {
        event.preventDefault();
        ctrl.stopAndClose();
      }}
      className="image-preview-dialog video-preview-dialog"
    >
      <div ref={panelRef} className="video-preview-panel">
        <button type="button" aria-label="关闭视频预览" onClick={ctrl.stopAndClose} className="image-preview-close">
          <Icon name="close" size={16} />
        </button>

        <div
          ref={stageRef}
          className={cn("video-preview-stage relative shrink-0 max-w-full overflow-hidden rounded-[6px] bg-transparent", showNoPosterSurface && "is-no-poster")}
        >
          <video
            ref={videoRef}
            className="video-preview-media block h-full w-full rounded-[6px] bg-transparent object-contain"
            controls={false}
            preload="none"
            playsInline
            crossOrigin="anonymous"
            disablePictureInPicture
            disableRemotePlayback
            controlsList="nodownload noremoteplayback nofullscreen"
            poster={ctrl.safePoster || undefined}
            onLoadedMetadata={event => {
              const el = event.currentTarget;
              if (el.videoWidth > 0 && el.videoHeight > 0) {
                ctrl.dimsRef.current = { width: el.videoWidth, height: el.videoHeight };
                layoutHandleRef.current?.resize();
              }
              const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
              ctrl.setDuration(dur);
              if (dur > 0 && ctrl.pendingSeekRef.current !== null) {
                const target = Math.min(ctrl.pendingSeekRef.current, dur);
                ctrl.pendingSeekRef.current = null;
                try {
                  el.currentTime = target;
                } catch {}
                ctrl.setCurrentTime(target);
              }
            }}
            onResize={event => {
              const el = event.currentTarget;
              if (el.videoWidth > 0 && el.videoHeight > 0) {
                ctrl.dimsRef.current = { width: el.videoWidth, height: el.videoHeight };
                layoutHandleRef.current?.resize();
              }
            }}
            onLoadedData={event => {
              if (event.currentTarget.readyState >= 2) ctrl.setHasVideoFrame(true);
            }}
            onCanPlay={event => {
              const el = event.currentTarget;
              if (el.readyState >= 2) ctrl.setHasVideoFrame(true);
              if (el.readyState >= 3) {
                ctrl.sourceLoadingLabelRef.current = "";
                ctrl.clearLoadingTimer();
              }
            }}
            onPlaying={() => {
              ctrl.setHasVideoFrame(true);
              ctrl.sourceLoadingLabelRef.current = "";
              ctrl.clearRecoveryTimer();
              ctrl.clearLoadingTimer();
            }}
            onTimeUpdate={event => {
              const el = event.currentTarget;
              if (!ctrl.seekingRef.current) ctrl.setCurrentTime(el.currentTime || 0);
              if (ctrl.wantsPlaybackRef.current && el.currentTime > ctrl.lastMediaTimeRef.current + 0.01) {
                ctrl.lastMediaTimeRef.current = el.currentTime;
                ctrl.sourceLoadingLabelRef.current = "";
                ctrl.clearLoadingTimer();
                ctrl.clearRecoveryTimer();
                ctrl.armRecovery();
              }
            }}
            onDurationChange={event => {
              const dur = event.currentTarget.duration;
              if (Number.isFinite(dur) && dur > 0) ctrl.setDuration(dur);
            }}
            onWaiting={() => {
              if (!ctrl.wantsPlaybackRef.current || showError) return;
              ctrl.scheduleLoading("正在缓冲…", true);
              ctrl.armRecovery();
            }}
            onStalled={() => {
              if (!ctrl.wantsPlaybackRef.current || showError) return;
              ctrl.scheduleLoading("正在缓冲…", true);
              ctrl.armRecovery();
            }}
            onPause={() => {
              ctrl.clearRecoveryTimer();
              ctrl.clearLoadingTimer();
            }}
            onEnded={() => {
              ctrl.wantsPlaybackRef.current = false;
              ctrl.setWantsPlayback(false);
              ctrl.setEnded(true);
              ctrl.sourceLoadingLabelRef.current = "";
              ctrl.clearRecoveryTimer();
              ctrl.clearLoadingTimer();
            }}
            onError={event => {
              const el = event.currentTarget;
              if (ctrl.closedRef.current || !el.getAttribute("src") || !el.error) return;
              if (el.error.code === 2) {
                if (ctrl.wantsPlaybackRef.current) ctrl.recoverNextRoute();
                else ctrl.failPlayback("播放线路暂不可用，请重试或在电脑端查看");
              } else {
                ctrl.failPlayback(el.error.code === 1 ? "播放已取消，请重试" : "视频无法播放，格式可能不受支持或文件已不可用");
              }
            }}
          />

          <VideoLightboxOverlays
            showLoading={showLoading}
            loadingLabel={ctrl.loadingLabel}
            showError={showError}
            failedMessage={ctrl.failedMessage}
            showCenterPlayOverlay={showCenterPlayOverlay}
            showNoPosterSurface={showNoPosterSurface}
            onStartPlayback={() => {
              if (!ctrl.wantsPlaybackRef.current) ctrl.startPlayback();
            }}
          />
        </div>

        {/* 下方与画面严格等宽的自绘三段式控制栏：play/pause + range + time */}
        <div ref={controlsRef} className="video-preview-controls mt-3 flex max-w-full min-w-0 shrink-0 flex-wrap items-center gap-x-3 gap-y-1">
          <button
            ref={playBtnRef}
            type="button"
            aria-label={playLabel}
            title={playLabel}
            onClick={() => {
              if (ctrl.wantsPlaybackRef.current) ctrl.pausePlayback();
              else ctrl.startPlayback();
            }}
            className="video-preview-play elves-focus-ring inline-grid h-8 w-8 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-[#ededed] hover:bg-white/15"
          >
            {/* 对齐 6072e9be6 conversation.css:920：全屏视频底栏播放/暂停图标固定 24px。 */}
            <Icon name={ctrl.wantsPlayback ? "pause" : "play"} size={24} />
          </button>

          <input
            type="range"
            className="video-preview-progress m-0 w-0 min-w-[min(48px,100%)] flex-1 border-0 bg-transparent p-0 accent-[var(--accent-solid)]"
            aria-label="视频播放进度"
            aria-valuetext={`${formatMediaTime(ctrl.currentTime)} / ${formatMediaTime(ctrl.duration)}`}
            min={0}
            max={ctrl.duration || 1}
            step={0.1}
            value={Math.min(ctrl.currentTime, ctrl.duration || 1)}
            disabled={!ctrl.duration || !ctrl.hasSource}
            onInput={event => {
              ctrl.seekingRef.current = true;
              ctrl.setCurrentTime(Number(event.currentTarget.value));
            }}
            onChange={event => {
              ctrl.seekingRef.current = false;
              const target = Number(event.currentTarget.value);
              const video = videoRef.current;
              if (Number.isFinite(target) && video) {
                ctrl.lastMediaTimeRef.current = target;
                try {
                  video.currentTime = target;
                } catch {}
                ctrl.setCurrentTime(target);
                ctrl.clearRecoveryTimer();
                if (ctrl.wantsPlaybackRef.current) ctrl.armRecovery();
              }
            }}
          />

          <span className="video-preview-time ml-auto flex-none text-right text-[0.78571rem] text-inherit tabular-nums">
            {formatMediaTime(ctrl.currentTime)} / {formatMediaTime(ctrl.duration)}
          </span>
        </div>

        <figcaption className="image-preview-caption">{title}</figcaption>
      </div>
    </dialog>,
    document.body,
  );
}
