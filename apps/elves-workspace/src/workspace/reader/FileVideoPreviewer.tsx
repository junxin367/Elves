// 文件阅读器页内视频预览器（对齐 V-07 / V-08 / 6072e9be6:file-preview.js:460-1080）：
// - ResizeObserver 真实宽高比无 600px 上限铺满视口（四周 12px 留白，隐藏卸载后仍保留已确认比例）；
// - 底部渐变悬浮 5 控件栏（play/pause -> range -> time -> volume/volumeOff -> fullscreen），无原生 controls；
// - 支持 Space/Enter/ArrowLeft/ArrowRight/M 快捷键、无封面 0.05s 首帧解码 + 方案 C 斜纹暗底与“无首帧封面”胶囊；
// - 180ms 延迟毛玻璃缓冲胶囊 + 15s 超时 + HEAD 探活识别 401/403/404/409/410/429 + 方案 A 错误重试卡；
// - 拦截原生全屏转交 SharedVideoLightbox，隐藏/全屏/卸载调用 releaseVideoElement 彻底释放 Range 连接，并支持全屏关闭双向进度回写。

import { Icon, Spinner, cn } from "@elves/ui";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatMediaTime } from "../../../../../assets/harness/format.js";
import { MEDIA_LOAD_TIMEOUT_MS, SharedVideoLightbox, VIDEO_PREVIEW_LOADING_DELAY_MS, releaseVideoElement } from "../media";

export interface FileVideoPreviewerProps {
  readonly filePath: string;
  readonly mediaUrl: string;
  readonly posterUrl?: string;
  readonly durationHint?: number;
  readonly widthHint?: number;
  readonly heightHint?: number;
  readonly visible?: boolean;
  readonly onOpenVideoPreview?: (payload: { src: string; poster?: string; title: string; initialTime: number; autoplay: boolean }) => void;
}

async function probeWorkspaceMediaHead(url: string, errorCode: number | undefined, signal: AbortSignal): Promise<string | null> {
  let reason =
    errorCode === 4 ? "当前设备不支持这种媒体格式或编码。" : errorCode === 3 ? "媒体解码失败，可能已损坏或编码不受支持。" : "播放中断，请检查线路后重试。";
  try {
    const reply = await fetch(url, {
      method: "HEAD",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal,
    });
    if (signal.aborted) return null;
    if (reply.status === 401 || reply.status === 403) return "访问授权已失效，请重新登录后重试。";
    if (reply.status === 404 || reply.status === 409 || reply.status === 410) return "视频文件已变更或不再可用，请刷新文件后重试。";
    if (reply.status === 429) reason = "当前设备的播放请求过多，请暂停其他媒体后重试。";
  } catch {
    if (signal.aborted) return null;
  }
  return reason;
}

function FileVideoOverlays({
  showOverlayPlay,
  playLabel,
  showNoPosterSurface,
  showLoading,
  showError,
  failedMessage,
  onTogglePlay,
  onRetry,
}: {
  readonly showOverlayPlay: boolean;
  readonly playLabel: string;
  readonly showNoPosterSurface: boolean;
  readonly showLoading: boolean;
  readonly showError: boolean;
  readonly failedMessage: string;
  readonly onTogglePlay: () => void;
  readonly onRetry: () => void;
}) {
  return (
    <>
      {showOverlayPlay ? (
        <div className="pointer-events-none absolute inset-0 z-[2] flex flex-col items-center justify-center gap-2.5 p-3 pb-10">
          <button
            type="button"
            aria-label={playLabel}
            title={playLabel}
            onClick={event => {
              event.preventDefault();
              event.stopPropagation();
              onTogglePlay();
            }}
            className="file-video-overlay-play pointer-events-auto grid h-[54px] w-[54px] cursor-pointer place-items-center rounded-full border-[1.5px] border-white/45 bg-black/56 pl-[2px] text-white shadow-[0_6px_20px_rgba(0,0,0,0.38)] backdrop-blur-[4px] transition-transform duration-150 hover:scale-105 hover:border-white/70 hover:bg-black/75"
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
      ) : null}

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
        <span className="truncate">正在缓冲…</span>
      </div>

      <div
        role="status"
        aria-live="polite"
        aria-hidden={!showError}
        onClick={event => event.stopPropagation()}
        className={cn(
          "file-video-error absolute inset-0 z-[2] flex items-center justify-center bg-[#111318ad] px-3 pt-3 pb-11 backdrop-blur-[4px] transition-opacity duration-150",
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
              onRetry();
            }}
            className="file-video-retry inline-flex h-8 min-w-[54px] cursor-pointer items-center justify-center rounded-[6px] border border-white/25 bg-white/12 px-3 text-[0.75rem] font-medium text-white hover:bg-white/22"
          >
            重试
          </button>
        </div>
      </div>
    </>
  );
}

function FileVideoControlsBar({
  playBtnRef,
  playing,
  playLabel,
  currentTime,
  effectiveDuration,
  canSeek,
  muted,
  onTogglePlay,
  onSeekInput,
  onSeekChange,
  onSeekPointerUp,
  onToggleMute,
  onFullscreen,
}: {
  readonly playBtnRef: React.RefObject<HTMLButtonElement | null>;
  readonly playing: boolean;
  readonly playLabel: string;
  readonly currentTime: number;
  readonly effectiveDuration: number;
  readonly canSeek: boolean;
  readonly muted: boolean;
  readonly onTogglePlay: () => void;
  readonly onSeekInput: (nextTime: number) => void;
  readonly onSeekChange: (nextTime: number) => void;
  readonly onSeekPointerUp: () => void;
  readonly onToggleMute: () => void;
  readonly onFullscreen: () => void;
}) {
  return (
    <div
      style={{ background: "linear-gradient(to top, rgba(0, 0, 0, 0.78) 0%, rgba(0, 0, 0, 0.42) 65%, transparent 100%)" }}
      className="file-video-controls absolute inset-x-0 bottom-0 z-[3] flex min-w-0 items-center gap-1 px-2 pt-5 pb-1.5 text-[#f3f4f6]"
    >
      <button
        ref={playBtnRef}
        type="button"
        aria-label={playLabel}
        title={playLabel}
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          onTogglePlay();
        }}
        className="file-video-btn elves-focus-ring inline-grid h-7 w-7 flex-none cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-inherit hover:bg-white/15"
      >
        <Icon name={playing ? "pause" : "play"} size={16} />
      </button>

      <input
        type="range"
        aria-label="播放进度"
        aria-valuetext={`${formatMediaTime(currentTime)} / ${formatMediaTime(effectiveDuration)}`}
        min={0}
        max={effectiveDuration || 1}
        step={0.1}
        value={Math.min(currentTime, effectiveDuration || 1)}
        disabled={!canSeek}
        onInput={event => onSeekInput(Number(event.currentTarget.value))}
        onChange={event => onSeekChange(Number(event.currentTarget.value))}
        onPointerUp={onSeekPointerUp}
        className="file-video-progress m-0 w-0 min-w-[min(36px,100%)] flex-1 cursor-pointer border-0 bg-transparent p-0 accent-[var(--accent-solid)]"
      />

      <span className="file-video-time flex-none select-none px-0.5 text-[0.75rem] whitespace-nowrap text-[#e5e7eb] tabular-nums">
        {formatMediaTime(currentTime)} / {formatMediaTime(effectiveDuration)}
      </span>

      <button
        type="button"
        aria-label={muted ? "取消静音" : "静音"}
        title={muted ? "取消静音" : "静音"}
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          onToggleMute();
        }}
        className="file-video-btn elves-focus-ring inline-grid h-7 w-7 flex-none cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-inherit hover:bg-white/15"
      >
        <Icon name={muted ? "volumeOff" : "volume"} size={16} />
      </button>

      <button
        type="button"
        aria-label="全屏查看视频"
        title="全屏查看视频"
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          onFullscreen();
        }}
        className="file-video-btn elves-focus-ring inline-grid h-7 w-7 flex-none cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-inherit hover:bg-white/15"
      >
        <Icon name="fullscreen" size={16} />
      </button>
    </div>
  );
}

function useFileVideoFullscreenBridge({
  filePath,
  mediaUrl,
  posterLoaded,
  posterUrl,
  videoRef,
  previewFrameAtZeroRef,
  rememberedTimeRef,
  suspendSource,
  onOpenVideoPreview,
  onOpenInlineLightbox,
}: {
  readonly filePath: string;
  readonly mediaUrl: string;
  readonly posterLoaded: boolean;
  readonly posterUrl?: string;
  readonly videoRef: React.RefObject<HTMLVideoElement | null>;
  readonly previewFrameAtZeroRef: React.RefObject<boolean>;
  readonly rememberedTimeRef: React.RefObject<number>;
  readonly suspendSource: () => void;
  readonly onOpenVideoPreview?: (payload: { src: string; poster?: string; title: string; initialTime: number; autoplay: boolean }) => void;
  readonly onOpenInlineLightbox: (startTime: number, autoplay: boolean) => void;
}) {
  const openFullscreenLightbox = useCallback(() => {
    const el = videoRef.current;
    const wasPlaying = Boolean(el && !el.paused && !el.ended);
    const currentPos = el?.ended
      ? 0
      : !previewFrameAtZeroRef.current && el && Number.isFinite(el.currentTime) && el.currentTime > 0
        ? el.currentTime
        : rememberedTimeRef.current;
    rememberedTimeRef.current = currentPos;
    suspendSource();
    if (onOpenVideoPreview) {
      onOpenVideoPreview({
        src: mediaUrl,
        poster: posterLoaded ? posterUrl : undefined,
        title: filePath,
        initialTime: currentPos,
        autoplay: wasPlaying || currentPos === 0,
      });
      return;
    }
    onOpenInlineLightbox(currentPos, wasPlaying || currentPos === 0);
  }, [
    filePath,
    mediaUrl,
    onOpenInlineLightbox,
    onOpenVideoPreview,
    posterLoaded,
    posterUrl,
    previewFrameAtZeroRef,
    rememberedTimeRef,
    suspendSource,
    videoRef,
  ]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    const onFsChange = () => {
      if (document.fullscreenElement !== el) return;
      void document.exitFullscreen?.().catch(() => {});
      openFullscreenLightbox();
    };
    const onWebkitFs = () => {
      (el as HTMLVideoElement & { webkitExitFullscreen?: () => void }).webkitExitFullscreen?.();
      openFullscreenLightbox();
    };
    document.addEventListener("fullscreenchange", onFsChange);
    el.addEventListener("webkitbeginfullscreen", onWebkitFs);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      el.removeEventListener("webkitbeginfullscreen", onWebkitFs);
    };
  }, [openFullscreenLightbox, videoRef]);

  return openFullscreenLightbox;
}

function useFileVideoPlaybackState({
  mediaUrl,
  posterUrl,
  durationHint,
  widthHint,
  heightHint,
  visible,
  videoRef,
  viewportRef,
  onOpenVideoPreview,
  filePath,
}: FileVideoPreviewerProps & {
  readonly videoRef: React.RefObject<HTMLVideoElement | null>;
  readonly viewportRef: React.RefObject<HTMLDivElement | null>;
}) {
  const probeControllerRef = useRef<AbortController | null>(null);
  const loadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timeoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seekReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dimsRef = useRef<{ w: number; h: number }>(
    widthHint && widthHint > 0 && heightHint && heightHint > 0 ? { w: widthHint, h: heightHint } : { w: 16, h: 9 },
  );
  const knownDimsRef = useRef(Boolean(widthHint && widthHint > 0 && heightHint && heightHint > 0));
  const rememberedTimeRef = useRef(0);
  const seekingRef = useRef(false);
  const previewFrameAtZeroRef = useRef(false);
  const previewSeekPendingRef = useRef(false);
  const hasStartedRef = useRef(false);
  const suspendedRef = useRef(false);

  const [boxSize, setBoxSize] = useState<{ w: number; h: number } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [muted, setMuted] = useState(false);
  const [hasFrame, setHasFrame] = useState(false);
  const [posterLoaded, setPosterLoaded] = useState(false);
  const [posterFailed, setPosterFailed] = useState(!posterUrl);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(durationHint && durationHint > 0 ? durationHint : 0);
  const [liveDuration, setLiveDuration] = useState(0);
  const [loadingVisible, setLoadingVisible] = useState(false);
  const [failedMessage, setFailedMessage] = useState("");
  const [fullscreenState, setFullscreenState] = useState<{ open: boolean; startTime: number; autoplay: boolean }>({
    open: false,
    startTime: 0,
    autoplay: false,
  });

  const clearTimers = useCallback(() => {
    if (loadingTimerRef.current !== null) {
      clearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
    }
    if (timeoutTimerRef.current !== null) {
      clearTimeout(timeoutTimerRef.current);
      timeoutTimerRef.current = null;
    }
    setLoadingVisible(false);
  }, []);

  const recomputeBoxSize = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp || !vp.clientWidth || !vp.clientHeight) return;
    const availW = Math.max(1, vp.clientWidth - 24);
    const availH = Math.max(1, vp.clientHeight - 24);
    const { w, h } = dimsRef.current;
    const scale = Math.min(availW / w, availH / h);
    setBoxSize({ w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) });
  }, [viewportRef]);

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    recomputeBoxSize();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(recomputeBoxSize);
    observer.observe(vp);
    return () => observer.disconnect();
  }, [recomputeBoxSize, viewportRef]);

  const probeFailure = useCallback(
    async (errorCode?: number) => {
      probeControllerRef.current?.abort();
      const ctrl = new AbortController();
      probeControllerRef.current = ctrl;
      return probeWorkspaceMediaHead(mediaUrl, errorCode, ctrl.signal);
    },
    [mediaUrl],
  );

  const scheduleLoading = useCallback(() => {
    if (loadingTimerRef.current === null) {
      loadingTimerRef.current = setTimeout(() => {
        loadingTimerRef.current = null;
        const el = videoRef.current;
        if (suspendedRef.current || !el || el.paused || el.readyState >= 3) return;
        setLoadingVisible(true);
      }, VIDEO_PREVIEW_LOADING_DELAY_MS);
    }
    if (timeoutTimerRef.current === null) {
      timeoutTimerRef.current = setTimeout(() => {
        timeoutTimerRef.current = null;
        setLoadingVisible(false);
        setPlaying(false);
        try {
          videoRef.current?.pause();
        } catch {}
        setFailedMessage("视频缓冲超时，请检查线路后重试。");
      }, MEDIA_LOAD_TIMEOUT_MS);
    }
  }, [videoRef]);

  const attachSource = useCallback(
    (forceMetadata: boolean) => {
      const el = videoRef.current;
      if (!el) return;
      suspendedRef.current = false;
      previewFrameAtZeroRef.current = false;
      previewSeekPendingRef.current = false;
      el.preload = forceMetadata ? "metadata" : "none";
      if (el.getAttribute("src") !== mediaUrl) el.src = mediaUrl;
      if (forceMetadata) el.load();
    },
    [mediaUrl, videoRef],
  );

  const suspendSource = useCallback(() => {
    const el = videoRef.current;
    if (el && !previewFrameAtZeroRef.current && !previewSeekPendingRef.current && el.readyState >= 1 && Number.isFinite(el.currentTime)) {
      rememberedTimeRef.current = el.ended ? 0 : el.currentTime;
    }
    suspendedRef.current = true;
    hasStartedRef.current = false;
    seekingRef.current = false;
    previewFrameAtZeroRef.current = false;
    previewSeekPendingRef.current = false;
    probeControllerRef.current?.abort();
    clearTimers();
    setPlaying(false);
    setHasFrame(false);
    releaseVideoElement(el);
  }, [clearTimers, videoRef]);

  useEffect(() => {
    dimsRef.current = widthHint && widthHint > 0 && heightHint && heightHint > 0 ? { w: widthHint, h: heightHint } : { w: 16, h: 9 };
    knownDimsRef.current = Boolean(widthHint && widthHint > 0 && heightHint && heightHint > 0);
    rememberedTimeRef.current = 0;
    hasStartedRef.current = false;
    setPosterLoaded(false);
    setPosterFailed(!posterUrl);
    setHasFrame(false);
    setPlaying(false);
    setEnded(false);
    setCurrentTime(0);
    setDuration(durationHint && durationHint > 0 ? durationHint : 0);
    setLiveDuration(0);
    setFailedMessage("");
    recomputeBoxSize();
  }, [durationHint, heightHint, mediaUrl, posterUrl, recomputeBoxSize, widthHint]);

  useEffect(() => {
    if (!visible || fullscreenState.open) {
      suspendSource();
      if (!visible && fullscreenState.open) setFullscreenState(prev => (prev.open ? { ...prev, open: false } : prev));
      return;
    }
    attachSource(!posterUrl || posterFailed || !knownDimsRef.current || rememberedTimeRef.current > 0);
    return () => {
      if (seekReleaseTimerRef.current !== null) clearTimeout(seekReleaseTimerRef.current);
      suspendSource();
    };
  }, [attachSource, fullscreenState.open, posterFailed, posterUrl, suspendSource, visible]);

  useEffect(() => {
    const onPageHide = () => suspendSource();
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, [suspendSource]);

  const handleOpenInlineLightbox = useCallback((startTime: number, autoplay: boolean) => {
    setFullscreenState({ open: true, startTime, autoplay });
  }, []);

  const openFullscreenLightbox = useFileVideoFullscreenBridge({
    filePath,
    mediaUrl,
    posterLoaded,
    posterUrl,
    videoRef,
    previewFrameAtZeroRef,
    rememberedTimeRef,
    suspendSource,
    onOpenVideoPreview,
    onOpenInlineLightbox: handleOpenInlineLightbox,
  });

  const togglePlay = useCallback(() => {
    const el = videoRef.current;
    if (!el || fullscreenState.open) return;
    if (failedMessage) {
      setFailedMessage("");
      attachSource(false);
      el.load();
    } else if (suspendedRef.current) {
      attachSource(false);
    }
    if (!el.paused && !el.ended) {
      el.pause();
      clearTimers();
      setPlaying(false);
      return;
    }
    if (el.ended || previewFrameAtZeroRef.current) {
      previewFrameAtZeroRef.current = false;
      previewSeekPendingRef.current = false;
      if (el.readyState >= 1) {
        try {
          el.currentTime = 0;
        } catch {}
      }
    }
    hasStartedRef.current = true;
    setEnded(false);
    scheduleLoading();
    void el.play().catch(err => {
      if ((err as { name?: string })?.name === "AbortError") return;
      clearTimers();
      setPlaying(false);
      void probeFailure(el.error?.code).then(reason => {
        if (reason) setFailedMessage(reason);
      });
    });
  }, [attachSource, clearTimers, failedMessage, fullscreenState.open, probeFailure, scheduleLoading, videoRef]);

  return {
    dimsRef,
    knownDimsRef,
    rememberedTimeRef,
    seekingRef,
    previewFrameAtZeroRef,
    previewSeekPendingRef,
    hasStartedRef,
    suspendedRef,
    seekReleaseTimerRef,
    boxSize,
    playing,
    setPlaying,
    ended,
    setEnded,
    muted,
    setMuted,
    hasFrame,
    setHasFrame,
    posterLoaded,
    setPosterLoaded,
    posterFailed,
    setPosterFailed,
    currentTime,
    setCurrentTime,
    duration,
    setDuration,
    liveDuration,
    setLiveDuration,
    loadingVisible,
    failedMessage,
    setFailedMessage,
    fullscreenState,
    setFullscreenState,
    clearTimers,
    recomputeBoxSize,
    probeFailure,
    scheduleLoading,
    openFullscreenLightbox,
    togglePlay,
  };
}

export function FileVideoPreviewer(props: FileVideoPreviewerProps) {
  const { filePath, mediaUrl, posterUrl, visible = true } = props;
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playBtnRef = useRef<HTMLButtonElement | null>(null);
  const st = useFileVideoPlaybackState({ ...props, visible, videoRef, viewportRef });

  const handleVideoKeyDown = (event: KeyboardEvent<HTMLVideoElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const el = videoRef.current;
    if (!el) return;
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      st.togglePlay();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
      if (!dur) return;
      event.preventDefault();
      st.previewFrameAtZeroRef.current = false;
      st.previewSeekPendingRef.current = false;
      st.hasStartedRef.current = true;
      const next = Math.max(0, Math.min(dur, (el.currentTime || 0) + (event.key === "ArrowRight" ? 5 : -5)));
      el.currentTime = next;
      st.rememberedTimeRef.current = next;
      st.setCurrentTime(next);
    } else if (event.key === "m" || event.key === "M") {
      event.preventDefault();
      el.muted = !el.muted;
      st.setMuted(el.muted);
    }
  };

  const showError = Boolean(st.failedMessage);
  const showLoading = st.loadingVisible && !showError && st.playing;
  const showPoster =
    st.posterLoaded && !st.playing && (!st.hasStartedRef.current || !st.hasFrame) && !st.seekingRef.current && !(st.hasFrame && st.currentTime > 0);
  const showNoPosterSurface = (!posterUrl || st.posterFailed) && !st.posterLoaded && !st.hasFrame;
  const showOverlayPlay = !st.playing && !st.seekingRef.current && !showError && !showLoading;
  const playLabel = st.playing ? "暂停视频" : st.ended ? "重播视频" : "播放视频";

  const knownDimWidth = st.knownDimsRef.current ? st.dimsRef.current.w : 0;
  const knownDimHeight = st.knownDimsRef.current ? st.dimsRef.current.h : 0;
  // 按 v0.1.3 基线还原（UIP-0297）：稳定传给 SharedVideoLightbox 的 dimensions 引用，防止页内状态更新引发全屏灯箱重置停播
  const lightboxDimensions = useMemo(
    () => (knownDimWidth > 0 && knownDimHeight > 0 ? { width: knownDimWidth, height: knownDimHeight } : null),
    [knownDimHeight, knownDimWidth],
  );

  return (
    <div ref={viewportRef} className="file-media-viewport relative grid min-h-0 flex-1 place-items-center overflow-hidden p-3" data-reader-preview="video">
      <div
        style={
          st.boxSize
            ? { width: `${st.boxSize.w}px`, height: `${st.boxSize.h}px` }
            : { width: "100%", maxHeight: "100%", aspectRatio: `${st.dimsRef.current.w} / ${st.dimsRef.current.h}` }
        }
        className={cn(
          "file-video-box relative flex max-h-full max-w-full min-h-0 min-w-0 items-center justify-center overflow-hidden rounded-[8px] bg-[#111318]",
          st.playing && "is-playing",
          showNoPosterSurface && "is-no-poster",
        )}
      >
        <video
          ref={videoRef}
          tabIndex={0}
          controls={false}
          preload="none"
          playsInline
          crossOrigin="anonymous"
          disablePictureInPicture
          disableRemotePlayback
          controlsList="nodownload noremoteplayback nofullscreen"
          aria-label={`视频预览：${filePath}`}
          onClick={event => {
            event.preventDefault();
            st.togglePlay();
          }}
          onKeyDown={handleVideoKeyDown}
          onLoadedMetadata={event => {
            const el = event.currentTarget;
            if (st.suspendedRef.current) return;
            if (el.videoWidth > 0 && el.videoHeight > 0) {
              st.dimsRef.current = { w: el.videoWidth, h: el.videoHeight };
              st.knownDimsRef.current = true;
              st.recomputeBoxSize();
            }
            const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
            if (dur > 0) {
              st.setLiveDuration(dur);
              st.setDuration(dur);
            }
            if (st.rememberedTimeRef.current > 0) {
              st.previewFrameAtZeroRef.current = false;
              st.previewSeekPendingRef.current = false;
              const target = dur > 0 ? Math.min(st.rememberedTimeRef.current, dur) : st.rememberedTimeRef.current;
              try {
                el.currentTime = target;
              } catch {}
              st.setCurrentTime(target);
            } else if (!st.posterLoaded && !st.hasStartedRef.current && el.paused && el.readyState < 2 && dur > 0) {
              st.previewSeekPendingRef.current = true;
              st.previewFrameAtZeroRef.current = true;
              try {
                el.currentTime = Math.min(0.05, dur / 10);
              } catch {}
            }
          }}
          onLoadedData={event => {
            if (event.currentTarget.readyState >= 2) st.setHasFrame(true);
          }}
          onSeeked={() => {
            if (st.previewSeekPendingRef.current) st.previewSeekPendingRef.current = false;
          }}
          onCanPlay={event => {
            if (event.currentTarget.readyState >= 2) st.setHasFrame(true);
            if (event.currentTarget.readyState >= 3) st.clearTimers();
          }}
          onPlaying={() => {
            st.clearTimers();
            st.setPlaying(true);
            st.setHasFrame(true);
            st.setFailedMessage("");
          }}
          onWaiting={() => {
            if (!st.suspendedRef.current && !showError) st.scheduleLoading();
          }}
          onStalled={() => {
            if (!st.suspendedRef.current && !showError) st.scheduleLoading();
          }}
          onTimeUpdate={event => {
            const el = event.currentTarget;
            if (st.seekingRef.current || st.previewFrameAtZeroRef.current) return;
            const t = Number.isFinite(el.currentTime) ? el.currentTime : 0;
            st.setCurrentTime(t);
            if (el.readyState >= 1) st.rememberedTimeRef.current = el.ended ? 0 : t;
          }}
          onDurationChange={event => {
            const dur = event.currentTarget.duration;
            if (Number.isFinite(dur) && dur > 0) {
              st.setLiveDuration(dur);
              st.setDuration(dur);
            }
          }}
          onVolumeChange={event => st.setMuted(event.currentTarget.muted || event.currentTarget.volume === 0)}
          onPause={() => {
            st.clearTimers();
            st.setPlaying(false);
          }}
          onEnded={() => {
            st.clearTimers();
            st.setPlaying(false);
            st.setEnded(true);
            st.rememberedTimeRef.current = 0;
          }}
          onError={event => {
            const el = event.currentTarget;
            if (st.suspendedRef.current || !el.getAttribute("src")) return;
            st.clearTimers();
            st.setPlaying(false);
            void st.probeFailure(el.error?.code).then(reason => {
              if (reason) st.setFailedMessage(reason);
            });
          }}
          className="file-video-player block h-full w-full cursor-pointer bg-transparent object-contain outline-none"
        />

        {posterUrl && !st.posterFailed ? (
          <img
            src={posterUrl}
            alt=""
            aria-hidden="true"
            hidden={!showPoster}
            onLoad={event => {
              const img = event.currentTarget;
              if (!img.naturalWidth || !img.naturalHeight) {
                st.setPosterLoaded(false);
                st.setPosterFailed(true);
                return;
              }
              st.setPosterLoaded(true);
              st.setPosterFailed(false);
              if (!st.knownDimsRef.current) {
                st.dimsRef.current = { w: img.naturalWidth, h: img.naturalHeight };
                st.knownDimsRef.current = true;
                st.recomputeBoxSize();
              }
            }}
            onError={() => {
              st.setPosterLoaded(false);
              st.setPosterFailed(true);
            }}
            className="file-video-poster pointer-events-none absolute inset-0 z-[1] h-full w-full bg-transparent object-contain"
          />
        ) : null}

        <FileVideoOverlays
          showOverlayPlay={showOverlayPlay}
          playLabel={playLabel}
          showNoPosterSurface={showNoPosterSurface}
          showLoading={showLoading}
          showError={showError}
          failedMessage={st.failedMessage}
          onTogglePlay={st.togglePlay}
          onRetry={() => {
            playBtnRef.current?.focus({ preventScroll: true });
            st.togglePlay();
          }}
        />

        <FileVideoControlsBar
          playBtnRef={playBtnRef}
          playing={st.playing}
          playLabel={playLabel}
          currentTime={st.currentTime}
          effectiveDuration={st.liveDuration || st.duration}
          canSeek={st.liveDuration > 0}
          muted={st.muted}
          onTogglePlay={st.togglePlay}
          onSeekInput={next => {
            if (st.seekReleaseTimerRef.current !== null) clearTimeout(st.seekReleaseTimerRef.current);
            st.seekingRef.current = true;
            st.setCurrentTime(next);
          }}
          onSeekChange={next => {
            if (st.seekReleaseTimerRef.current !== null) clearTimeout(st.seekReleaseTimerRef.current);
            st.seekingRef.current = false;
            const el = videoRef.current;
            if (Number.isFinite(next) && el) {
              st.previewFrameAtZeroRef.current = false;
              st.previewSeekPendingRef.current = false;
              if (el.readyState >= 2) st.hasStartedRef.current = true;
              el.currentTime = next;
              st.rememberedTimeRef.current = next;
              st.setCurrentTime(next);
            }
          }}
          onSeekPointerUp={() => {
            if (!st.seekingRef.current) return;
            if (st.seekReleaseTimerRef.current !== null) clearTimeout(st.seekReleaseTimerRef.current);
            st.seekReleaseTimerRef.current = setTimeout(() => {
              st.seekingRef.current = false;
            }, 0);
          }}
          onToggleMute={() => {
            const el = videoRef.current;
            if (!el) return;
            el.muted = !el.muted;
            st.setMuted(el.muted);
          }}
          onFullscreen={st.openFullscreenLightbox}
        />
      </div>

      <SharedVideoLightbox
        open={st.fullscreenState.open && visible}
        src={mediaUrl}
        poster={st.posterLoaded ? posterUrl : undefined}
        title={filePath}
        initialTime={st.fullscreenState.startTime}
        autoplay={st.fullscreenState.autoplay}
        dimensions={lightboxDimensions}
        onProbeFailure={st.probeFailure}
        onClose={lastTime => {
          if (typeof lastTime === "number" && Number.isFinite(lastTime) && lastTime >= 0) {
            st.rememberedTimeRef.current = lastTime;
            st.setCurrentTime(lastTime);
          }
          st.setFullscreenState(prev => ({ ...prev, open: false }));
        }}
      />
    </div>
  );
}
