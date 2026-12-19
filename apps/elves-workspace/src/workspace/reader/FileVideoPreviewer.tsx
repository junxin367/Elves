// 用户要求文件内视频：1) 读取视频真实尺寸按真实比例（竖屏/横屏等）显示，不再默认写死横屏；
// 2) 未播放时展示真实封面（优先服务端缩略图，不可用时自动降级解码首帧）并始终显示居中播放按钮；
// 3) 保留页内直接播放与统一轻量底部控制栏，右下角唯一全屏按钮直连 #video-preview-dialog（不覆盖整个 Harness）。（LP-0747 按 6072e9be6 恢复）
// 文件阅读器页内视频预览器（对齐 V-07 / V-08 / 6072e9be6:file-preview.js:460-1080）：
// - ResizeObserver 真实宽高比无 600px 上限铺满视口（四周 12px 留白，隐藏卸载后仍保留已确认比例）；
// - 底部渐变悬浮 5 控件栏（play/pause -> range -> time -> volume/volumeOff -> fullscreen），无原生 controls；
// - 支持 Space/Enter/ArrowLeft/ArrowRight/M 快捷键、无封面 0.05s 首帧解码 + 方案 C 斜纹暗底与“无首帧封面”胶囊；
// - 180ms 延迟毛玻璃缓冲胶囊 + 15s 超时 + HEAD 探活识别 401/403/404/409/410/429 + 方案 A 错误重试卡；
// - 拦截原生全屏转交 SharedVideoLightbox，隐藏/全屏/卸载调用 releaseVideoElement 彻底释放 Range 连接，并支持全屏关闭双向进度回写。

import { Icon, Spinner, cn } from "@elves/ui";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MEDIA_LOAD_TIMEOUT_MS, SharedVideoLightbox, VIDEO_PREVIEW_LOADING_DELAY_MS, releaseVideoElement } from "../media";
import { FileVideoControlsBar, type WorkspaceMediaProbeResult, probeWorkspaceMediaHead, startMediaPlayback } from "./MediaLightboxDialogs";

export { type WorkspaceMediaProbeResult, probeWorkspaceMediaHead, startMediaPlayback };

export interface FileVideoPreviewerProps {
  readonly filePath: string;
  readonly mediaUrl: string;
  readonly posterUrl?: string;
  readonly durationHint?: number;
  readonly widthHint?: number;
  readonly heightHint?: number;
  readonly visible?: boolean;
  readonly onInvalidate?: (status: number) => void;
  readonly onOpenVideoPreview?: (payload: { src: string; poster?: string; title: string; initialTime: number; autoplay: boolean }) => void;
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

function useFileVideoBufferState(
  videoRef: React.RefObject<HTMLVideoElement | null>,
  retiredRef: React.RefObject<boolean>,
  suspendedRef: React.RefObject<boolean>,
  setPlaying: (next: boolean) => void,
) {
  const loadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timeoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadingVisibleRef = useRef(false);
  const failedMessageRef = useRef("");
  const [loadingVisible, setLoadingVisible] = useState(false);
  const [failedMessage, setFailedMessage] = useState("");

  const setLoadingVisibleState = useCallback((next: boolean) => {
    loadingVisibleRef.current = next;
    setLoadingVisible(next);
  }, []);

  const setFailedMessageState = useCallback((next: string) => {
    failedMessageRef.current = next;
    setFailedMessage(next);
  }, []);

  const hasActiveBufferTimers = useCallback(() => loadingTimerRef.current !== null || timeoutTimerRef.current !== null, []);

  const clearTimers = useCallback(() => {
    if (loadingTimerRef.current !== null) {
      clearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
    }
    if (timeoutTimerRef.current !== null) {
      clearTimeout(timeoutTimerRef.current);
      timeoutTimerRef.current = null;
    }
    setLoadingVisibleState(false);
  }, [setLoadingVisibleState]);

  // 按 6072e9be6 恢复（LP-0749 / LP-0751）：旧位置 assets/harness/file-preview.js:1072-1082，仅非暂停态启动缓冲与不重置的 15s 超时
  const onBufferWait = useCallback(
    (target?: HTMLVideoElement | null) => {
      const el = target ?? videoRef.current;
      if (retiredRef.current || suspendedRef.current || !el || el.paused || failedMessageRef.current) return;
      if (!loadingVisibleRef.current && loadingTimerRef.current === null) {
        loadingTimerRef.current = setTimeout(() => {
          loadingTimerRef.current = null;
          const current = videoRef.current ?? el;
          if (retiredRef.current || suspendedRef.current || !current || current.paused || failedMessageRef.current || current.readyState >= 3) return;
          setLoadingVisibleState(true);
        }, VIDEO_PREVIEW_LOADING_DELAY_MS);
      }
      // 与正文播放器相同：15 秒无进度后提供原地重试，避免网络中断永久停在加载中；不因重复 stalled 重置超时起点。
      if (timeoutTimerRef.current === null) {
        timeoutTimerRef.current = setTimeout(() => {
          timeoutTimerRef.current = null;
          const current = videoRef.current ?? el;
          if (retiredRef.current || suspendedRef.current || !current || current.paused) return;
          setLoadingVisibleState(false);
          setPlaying(false);
          current.pause();
          setFailedMessageState("播放暂时中断，请检查线路后重试。");
        }, MEDIA_LOAD_TIMEOUT_MS);
      }
    },
    [setFailedMessageState, setLoadingVisibleState, videoRef],
  );

  return { failedMessageRef, loadingVisible, failedMessage, setFailedMessageState, hasActiveBufferTimers, clearTimers, onBufferWait };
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
  onInvalidate,
  onOpenVideoPreview,
  filePath,
}: FileVideoPreviewerProps & {
  readonly videoRef: React.RefObject<HTMLVideoElement | null>;
  readonly viewportRef: React.RefObject<HTMLDivElement | null>;
}) {
  const probeControllerRef = useRef<AbortController | null>(null);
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
  const retiredRef = useRef(false);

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
  const [fullscreenState, setFullscreenState] = useState<{ open: boolean; startTime: number; autoplay: boolean }>({
    open: false,
    startTime: 0,
    autoplay: false,
  });

  const { failedMessageRef, loadingVisible, failedMessage, setFailedMessageState, hasActiveBufferTimers, clearTimers, onBufferWait } = useFileVideoBufferState(
    videoRef,
    retiredRef,
    suspendedRef,
    setPlaying,
  );

  // 按 6072e9be6 恢复（LP-0750）：旧位置 assets/harness/file-preview.js:623-627，pause/timeupdate/error/unload 统一记忆播放进度
  const remember = useCallback(
    (target?: HTMLVideoElement | null) => {
      const el = target ?? videoRef.current;
      if (!el || previewFrameAtZeroRef.current || previewSeekPendingRef.current || !el.readyState || !Number.isFinite(el.currentTime)) return;
      rememberedTimeRef.current = el.ended ? 0 : el.currentTime;
    },
    [videoRef],
  );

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
    retiredRef.current = false;
    return () => {
      retiredRef.current = true;
    };
  }, []);

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    recomputeBoxSize();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(recomputeBoxSize);
    observer.observe(vp);
    return () => observer.disconnect();
  }, [recomputeBoxSize, viewportRef]);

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
    if (!suspendedRef.current) remember(el);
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
  }, [clearTimers, remember, videoRef]);

  const probeFailure = useCallback(
    async (errorCode?: number) => {
      probeControllerRef.current?.abort();
      const ctrl = new AbortController();
      probeControllerRef.current = ctrl;
      const result = await probeWorkspaceMediaHead(mediaUrl, errorCode, ctrl.signal);
      if (!result || retiredRef.current) return null;
      if (result.kind === "invalidate") {
        suspendSource();
        if (onInvalidate) {
          onInvalidate(result.status);
          return null;
        }
        // 按 6072e9be6 恢复（LP-0765）：旧位置 assets/harness/session-files.js:1986
        return result.status === 401 || result.status === 403 ? "文件访问授权已失效" : "文件已变化或不可用，请重新打开";
      }
      return result.reason;
    },
    [mediaUrl, onInvalidate, suspendSource],
  );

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
    setFailedMessageState("");
    recomputeBoxSize();
  }, [durationHint, heightHint, mediaUrl, posterUrl, widthHint]);

  useEffect(() => {
    const docHidden = typeof document !== "undefined" && document.hidden;
    if (!visible || docHidden || fullscreenState.open) {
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
    const onVisibilityChange = () => {
      if (retiredRef.current) return;
      if (typeof document !== "undefined" && document.hidden) {
        suspendSource();
      } else if (visible && !fullscreenState.open && suspendedRef.current) {
        attachSource(!posterUrl || posterFailed || !knownDimsRef.current || rememberedTimeRef.current > 0);
      }
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [attachSource, fullscreenState.open, posterFailed, posterUrl, suspendSource, visible]);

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

  return {
    dimsRef,
    knownDimsRef,
    rememberedTimeRef,
    seekingRef,
    previewFrameAtZeroRef,
    previewSeekPendingRef,
    hasStartedRef,
    suspendedRef,
    retiredRef,
    failedMessageRef,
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
    setFailedMessage: setFailedMessageState,
    fullscreenState,
    setFullscreenState,
    clearTimers,
    hasActiveBufferTimers,
    remember,
    attachSource,
    suspendSource,
    recomputeBoxSize,
    probeFailure,
    onBufferWait,
    openFullscreenLightbox,
  };
}

type FileVideoPlaybackState = ReturnType<typeof useFileVideoPlaybackState>;

function createFileVideoHandlers(st: FileVideoPlaybackState, videoRef: React.RefObject<HTMLVideoElement | null>, visible: boolean) {
  const togglePlay = () => {
    const el = videoRef.current;
    if (!el || st.retiredRef.current || st.fullscreenState.open) return;
    if (st.failedMessageRef.current) {
      st.setFailedMessage("");
      st.attachSource(false);
      el.load();
    } else if (st.suspendedRef.current) {
      st.attachSource(false);
    }
    if (!el.paused && !el.ended) {
      el.pause();
      st.clearTimers();
      st.setPlaying(false);
      return;
    }
    if (el.ended || st.previewFrameAtZeroRef.current) {
      st.previewFrameAtZeroRef.current = false;
      st.previewSeekPendingRef.current = false;
      if (el.readyState >= 1) {
        el.currentTime = 0;
      }
    }
    st.hasStartedRef.current = true;
    st.setEnded(false);
    st.setFailedMessage("");
    // 按 6072e9be6 恢复（LP-0746）：旧位置 assets/harness/file-preview.js:368-372,769，策略拦截自动播放时直接提示手动点击播放
    void startMediaPlayback(el, {
      isRetired: () => st.retiredRef.current,
      isSuspended: () => st.suspendedRef.current,
      onFailure: reason => {
        st.clearTimers();
        st.setPlaying(false);
        if (!el.paused) el.pause();
        st.setFailedMessage(reason);
      },
    });
  };

  const handleVideoKeyDown = (event: KeyboardEvent<HTMLVideoElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const el = videoRef.current;
    if (!el) return;
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      togglePlay();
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

  const clearSeekReleaseTimer = () => {
    if (st.seekReleaseTimerRef.current !== null) {
      clearTimeout(st.seekReleaseTimerRef.current);
      st.seekReleaseTimerRef.current = null;
    }
  };
  const syncTimeAfterSeekAbort = () => {
    if (!st.seekingRef.current) return;
    st.seekingRef.current = false;
    const el = videoRef.current;
    if (el && !st.previewFrameAtZeroRef.current && Number.isFinite(el.currentTime)) {
      st.setCurrentTime(el.currentTime);
    }
  };

  const videoHandlers = {
    onContextMenu: (event: React.MouseEvent<HTMLVideoElement>) => event.preventDefault(),
    onClick: (event: React.MouseEvent<HTMLVideoElement>) => {
      event.preventDefault();
      togglePlay();
    },
    onKeyDown: handleVideoKeyDown,
    onPlay: () => {
      // 按 6072e9be6 恢复（LP-0749）：旧位置 assets/harness/file-preview.js:1061-1071，不可见时原生 play 立即卸载释放连接
      const isVisible = visible && (typeof document === "undefined" || !document.hidden);
      if (!isVisible) {
        st.suspendSource();
        return;
      }
      st.hasStartedRef.current = true;
      st.previewFrameAtZeroRef.current = false;
      st.previewSeekPendingRef.current = false;
      st.setFailedMessage("");
      st.setPlaying(true);
    },
    onLoadedMetadata: (event: React.SyntheticEvent<HTMLVideoElement>) => {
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
        el.currentTime = target;
        st.setCurrentTime(target);
      } else if (!st.posterLoaded && !st.hasStartedRef.current && el.paused && el.readyState < 2 && dur > 0) {
        st.previewSeekPendingRef.current = true;
        st.previewFrameAtZeroRef.current = true;
        el.currentTime = Math.min(0.05, dur / 10);
      }
    },
    onLoadedData: (event: React.SyntheticEvent<HTMLVideoElement>) => {
      if (event.currentTarget.readyState >= 2) st.setHasFrame(true);
    },
    onSeeked: () => {
      if (st.previewSeekPendingRef.current) st.previewSeekPendingRef.current = false;
    },
    onCanPlay: (event: React.SyntheticEvent<HTMLVideoElement>) => {
      if (event.currentTarget.readyState >= 2) st.setHasFrame(true);
      if (event.currentTarget.readyState >= 3) st.clearTimers();
    },
    onPlaying: () => {
      st.clearTimers();
      st.setPlaying(true);
      st.setHasFrame(true);
      st.setFailedMessage("");
    },
    onWaiting: (event: React.SyntheticEvent<HTMLVideoElement>) => {
      st.onBufferWait(event.currentTarget);
    },
    onStalled: (event: React.SyntheticEvent<HTMLVideoElement>) => {
      // 按 6072e9be6 恢复（LP-0749）：旧位置 assets/harness/file-preview.js:1084-1087，readyState >= 3 不误判卡顿
      if (event.currentTarget.readyState >= 3) return;
      st.onBufferWait(event.currentTarget);
    },
    onTimeUpdate: (event: React.SyntheticEvent<HTMLVideoElement>) => {
      const el = event.currentTarget;
      // 按 6072e9be6 恢复（LP-0750）：旧位置 assets/harness/file-preview.js:1106-1113，readyState >= 3 时主动清残留缓冲/超时定时器
      if ((st.loadingVisible || st.hasActiveBufferTimers()) && el.readyState >= 3) {
        st.clearTimers();
      }
      if (st.seekingRef.current || st.previewFrameAtZeroRef.current) return;
      const t = Number.isFinite(el.currentTime) ? el.currentTime : 0;
      st.setCurrentTime(t);
      st.remember(el);
    },
    onDurationChange: (event: React.SyntheticEvent<HTMLVideoElement>) => {
      const dur = event.currentTarget.duration;
      if (Number.isFinite(dur) && dur > 0) {
        st.setLiveDuration(dur);
        st.setDuration(dur);
      }
    },
    onVolumeChange: (event: React.SyntheticEvent<HTMLVideoElement>) => st.setMuted(event.currentTarget.muted || event.currentTarget.volume === 0),
    onPause: (event: React.SyntheticEvent<HTMLVideoElement>) => {
      // 按 6072e9be6 恢复（LP-0750）：旧位置 assets/harness/file-preview.js:1100-1105，暂停立即记住进度
      st.clearTimers();
      st.remember(event.currentTarget);
      st.setPlaying(false);
    },
    onEnded: () => {
      st.clearTimers();
      st.setPlaying(false);
      st.setEnded(true);
      st.rememberedTimeRef.current = 0;
    },
    onError: (event: React.SyntheticEvent<HTMLVideoElement>) => {
      const el = event.currentTarget;
      if (st.suspendedRef.current || !el.getAttribute("src")) return;
      // 按 6072e9be6 恢复（LP-0750）：旧位置 assets/harness/file-preview.js:1120-1128，错误先记进度再清定时器并 HEAD 探活
      st.remember(el);
      st.clearTimers();
      st.setPlaying(false);
      void st.probeFailure(el.error?.code).then(reason => {
        if (reason) st.setFailedMessage(reason);
      });
    },
  };

  const controlHandlers = {
    onSeekInput: (next: number) => {
      clearSeekReleaseTimer();
      st.seekingRef.current = true;
      st.setCurrentTime(next);
    },
    onSeekChange: (next: number) => {
      clearSeekReleaseTimer();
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
    },
    onSeekPointerUp: () => {
      if (!st.seekingRef.current) return;
      clearSeekReleaseTimer();
      st.seekReleaseTimerRef.current = setTimeout(() => {
        st.seekReleaseTimerRef.current = null;
        syncTimeAfterSeekAbort();
      }, 0);
    },
    onSeekCancel: () => {
      clearSeekReleaseTimer();
      syncTimeAfterSeekAbort();
    },
    onToggleMute: () => {
      const el = videoRef.current;
      if (!el) return;
      el.muted = !el.muted;
      st.setMuted(el.muted);
    },
  };

  return { togglePlay, videoHandlers, controlHandlers };
}

export function FileVideoPreviewer(props: FileVideoPreviewerProps) {
  const { filePath, mediaUrl, posterUrl, visible = true } = props;
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playBtnRef = useRef<HTMLButtonElement | null>(null);
  const st = useFileVideoPlaybackState({ ...props, visible, videoRef, viewportRef });
  const { togglePlay, videoHandlers, controlHandlers } = createFileVideoHandlers(st, videoRef, visible);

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
          aria-label={`视频：${filePath}`}
          {...videoHandlers}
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
          onTogglePlay={togglePlay}
          onRetry={() => {
            playBtnRef.current?.focus({ preventScroll: true });
            togglePlay();
          }}
        />

        <FileVideoControlsBar
          filePath={filePath}
          playBtnRef={playBtnRef}
          playing={st.playing}
          playLabel={playLabel}
          currentTime={st.currentTime}
          effectiveDuration={st.liveDuration || st.duration}
          canSeek={st.liveDuration > 0}
          muted={st.muted}
          onTogglePlay={togglePlay}
          {...controlHandlers}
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
