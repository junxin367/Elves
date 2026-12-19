// SharedVideoLightbox 播放与恢复状态机 Hook（方案 A/C、多线路切源、180ms 缓冲胶囊、15s 超时、前后台/关闭释放 Range）。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { remoteMediaCandidates } from "../../../../../assets/harness/channels.js";
import { loadVideoPoster } from "../../engines/markdown/mediaActions";
import { isSafeImageSourceUrl, isSafeMediaStreamUrl } from "../reader/readerModels";
import { MEDIA_LOAD_TIMEOUT_MS, VIDEO_PREVIEW_LOADING_DELAY_MS, registerActiveMediaCloser, releaseVideoElement } from "./activeMediaRegistry";
import type { MediaPreviewDimensions, fitMediaPreview } from "./mediaPreviewDismiss";

const REMOTE_VIDEO_ROUTE_PATTERN = /^\/api\/(?:videos\/[a-f0-9]{64}|input-files\/[0-9a-f-]{36}\/(?:[0-9]|1[0-5])\/video)$/u;

export interface UseSharedVideoControllerOptions {
  readonly open: boolean;
  readonly src: string;
  readonly poster?: string;
  readonly candidates?: readonly string[];
  readonly initialTime: number;
  readonly dimensions?: MediaPreviewDimensions | null;
  readonly loadDelayMs?: number;
  readonly loadTimeoutMs?: number;
  readonly onProbeFailure?: (errorCode?: number) => Promise<string | null | undefined>;
  readonly onClose: (lastTime?: number) => void;
  readonly videoRef: React.RefObject<HTMLVideoElement | null>;
  readonly layoutHandleRef: React.RefObject<ReturnType<typeof fitMediaPreview> | null>;
}

const CHANNEL_MEDIA_TOKEN_PATTERN = /^[a-f0-9]{64}$/u;

function isSecondaryChannelVideoUrl(trimmed: string): boolean {
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (!REMOTE_VIDEO_ROUTE_PATTERN.test(parsed.pathname)) return false;
    const token = parsed.searchParams.get("channel_token") || "";
    return CHANNEL_MEDIA_TOKEN_PATTERN.test(token);
  } catch {
    return false;
  }
}

function isAllowedVideoSource(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (trimmed.startsWith("blob:")) return true;
  return isSafeMediaStreamUrl(trimmed) || isSecondaryChannelVideoUrl(trimmed);
}

// 按 6072e9be6 恢复（LP-0387）：旧位置 assets/harness/attachments.js:480-520
export function resolveSafeRoutes(
  providedCandidates: readonly string[] | undefined,
  src: string,
  getRemoteCandidates: (path: string) => readonly string[] = remoteMediaCandidates,
): string[] {
  const trimmedSrc = String(src || "").trim();
  let rawList: readonly string[];
  if (providedCandidates && providedCandidates.length > 0) {
    rawList = providedCandidates;
  } else if (trimmedSrc && REMOTE_VIDEO_ROUTE_PATTERN.test(trimmedSrc)) {
    const routes = getRemoteCandidates(trimmedSrc);
    rawList = routes.length > 0 ? routes : [trimmedSrc];
  } else {
    rawList = trimmedSrc ? [trimmedSrc] : [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    const trimmed = String(item || "").trim();
    if (!trimmed || seen.has(trimmed) || !isAllowedVideoSource(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function useSharedVideoLifecycle({
  open,
  safeRoutes,
  safePoster,
  dimensions,
  videoRef,
  layoutHandleRef,
  dimsRef,
  closedRef,
  onResetState,
  onPosterReady,
  onPosterFailed,
  pausePlayback,
  stopAndClose,
  clearRecoveryTimer,
  clearLoadingTimer,
}: {
  readonly open: boolean;
  readonly safeRoutes: readonly string[];
  readonly safePoster: string;
  readonly dimensions?: MediaPreviewDimensions | null;
  readonly videoRef: React.RefObject<HTMLVideoElement | null>;
  readonly layoutHandleRef: React.RefObject<ReturnType<typeof fitMediaPreview> | null>;
  readonly dimsRef: React.RefObject<MediaPreviewDimensions>;
  readonly closedRef: React.RefObject<boolean>;
  readonly onResetState: () => void;
  readonly onPosterReady: () => void;
  readonly onPosterFailed: () => void;
  readonly pausePlayback: () => void;
  readonly stopAndClose: () => void;
  readonly clearRecoveryTimer: () => void;
  readonly clearLoadingTimer: () => void;
}) {
  useEffect(() => {
    if (!open || safeRoutes.length === 0) return;
    onResetState();
    const ownerDialog = videoRef.current?.closest?.("dialog") ?? null;
    const unregister = registerActiveMediaCloser(stopAndClose, ownerDialog);
    let coverImg: HTMLImageElement | null = null;
    let posterHandle: ReturnType<typeof loadVideoPoster> | null = null;
    if (safePoster && typeof Image === "function") {
      // 按 6072e9be6 恢复（LP-0387）：旧位置 assets/harness/attachments.js:485-500
      coverImg = new Image();
      posterHandle = loadVideoPoster(
        coverImg,
        safePoster,
        resolvedSrc => {
          if (closedRef.current) return;
          if (videoRef.current && resolvedSrc) {
            videoRef.current.poster = resolvedSrc;
          }
          onPosterReady();
          if (!dimensions && coverImg && coverImg.naturalWidth > 0 && coverImg.naturalHeight > 0) {
            dimsRef.current = { width: coverImg.naturalWidth, height: coverImg.naturalHeight };
            layoutHandleRef.current?.resize();
          }
        },
        () => {
          if (closedRef.current) return;
          onPosterFailed();
          videoRef.current?.removeAttribute("poster");
        },
      );
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") pausePlayback();
    };
    const handlePageHide = () => stopAndClose();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", handlePageHide);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pagehide", handlePageHide);
      posterHandle?.dispose();
      if (coverImg) {
        coverImg.onload = null;
        coverImg.onerror = null;
        try {
          coverImg.removeAttribute("src");
        } catch {}
      }
      unregister();
      clearRecoveryTimer();
      clearLoadingTimer();
      releaseVideoElement(videoRef.current);
    };
  }, [
    clearLoadingTimer,
    clearRecoveryTimer,
    closedRef,
    dimensions,
    dimsRef,
    layoutHandleRef,
    onPosterFailed,
    onPosterReady,
    onResetState,
    open,
    pausePlayback,
    safePoster,
    safeRoutes,
    stopAndClose,
    videoRef,
  ]);
}

export function useSharedVideoController({
  open,
  src,
  poster,
  candidates: providedCandidates,
  initialTime,
  dimensions,
  loadDelayMs = VIDEO_PREVIEW_LOADING_DELAY_MS,
  loadTimeoutMs = MEDIA_LOAD_TIMEOUT_MS,
  onProbeFailure,
  onClose,
  videoRef,
  layoutHandleRef,
}: UseSharedVideoControllerOptions) {
  const safeRoutes = useMemo(() => resolveSafeRoutes(providedCandidates, src), [providedCandidates, src]);
  const safePoster = useMemo(() => {
    const trimmed = String(poster || "").trim();
    if (!trimmed) return "";
    return trimmed.startsWith("blob:") || isSafeImageSourceUrl(trimmed) ? trimmed : "";
  }, [poster]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onProbeFailureRef = useRef(onProbeFailure);
  onProbeFailureRef.current = onProbeFailure;

  const dimsRef = useRef<MediaPreviewDimensions>(dimensions && dimensions.width > 0 && dimensions.height > 0 ? dimensions : { width: 16, height: 9 });
  const closedRef = useRef(false);
  const wantsPlaybackRef = useRef(false);
  const pendingSeekRef = useRef<number | null>(initialTime > 0 ? initialTime : null);
  const lastMediaTimeRef = useRef(initialTime > 0 ? initialTime : 0);
  const attemptRef = useRef(0);
  const playRequestRef = useRef(0);
  const failureTokenRef = useRef(0);
  const attemptedSourcesRef = useRef<Set<string>>(new Set());
  const sourceLoadingLabelRef = useRef("");
  const loadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seekingRef = useRef(false);

  const [wantsPlayback, setWantsPlayback] = useState(false);
  const [hasSource, setHasSource] = useState(false);
  const [hasVideoFrame, setHasVideoFrame] = useState(false);
  const [posterUnavailable, setPosterUnavailable] = useState(!safePoster);
  const [loadingVisible, setLoadingVisible] = useState(false);
  const [loadingLabel, setLoadingLabel] = useState("正在加载…");
  const [failedMessage, setFailedMessage] = useState("");
  const [currentTime, setCurrentTime] = useState(initialTime > 0 ? initialTime : 0);
  const [duration, setDuration] = useState(0);
  const [ended, setEnded] = useState(false);

  const clearLoadingTimer = useCallback(() => {
    if (loadingTimerRef.current !== null) {
      clearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
    }
    setLoadingVisible(false);
  }, []);

  const clearRecoveryTimer = useCallback(() => {
    if (recoveryTimerRef.current !== null) {
      clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
    }
  }, []);

  const scheduleLoading = useCallback(
    (label = "正在加载…", preserveSourceLabel = false) => {
      setLoadingLabel(preserveSourceLabel && sourceLoadingLabelRef.current ? sourceLoadingLabelRef.current : label);
      if (loadingTimerRef.current !== null) return;
      loadingTimerRef.current = setTimeout(() => {
        loadingTimerRef.current = null;
        const video = videoRef.current;
        if (closedRef.current || !wantsPlaybackRef.current || !video || video.readyState >= 3) return;
        setLoadingVisible(true);
      }, loadDelayMs);
    },
    [loadDelayMs, videoRef],
  );

  const failPlayback = useCallback(
    (message: string) => {
      const token = ++failureTokenRef.current;
      clearRecoveryTimer();
      sourceLoadingLabelRef.current = "";
      clearLoadingTimer();
      wantsPlaybackRef.current = false;
      setWantsPlayback(false);
      setFailedMessage(message);
      ++playRequestRef.current;
      const video = videoRef.current;
      try {
        video?.pause();
      } catch {}
      const probe = onProbeFailureRef.current;
      if (probe) {
        void Promise.resolve(probe(video?.error?.code))
          .then(reason => {
            if (!closedRef.current && token === failureTokenRef.current && reason) setFailedMessage(reason);
          })
          .catch(() => {});
      }
    },
    [clearLoadingTimer, clearRecoveryTimer, videoRef],
  );

  const selectSourceRef = useRef<(source: string, targetTime: number, label?: string) => void>(() => {});

  const recoverNextRoute = useCallback(() => {
    if (closedRef.current || !wantsPlaybackRef.current) return;
    const nextSource = safeRoutes.find(item => !attemptedSourcesRef.current.has(item));
    if (!nextSource) {
      failPlayback("播放线路暂不可用，请重试或在电脑端查看");
      return;
    }
    const video = videoRef.current;
    const resumeAt = pendingSeekRef.current ?? (video && Number.isFinite(video.currentTime) ? video.currentTime : lastMediaTimeRef.current);
    selectSourceRef.current(nextSource, resumeAt, "正在切换播放线路…");
  }, [failPlayback, safeRoutes, videoRef]);

  const armRecovery = useCallback(() => {
    if (recoveryTimerRef.current !== null || !wantsPlaybackRef.current || closedRef.current) return;
    const observed = attemptRef.current;
    recoveryTimerRef.current = setTimeout(() => {
      recoveryTimerRef.current = null;
      if (closedRef.current || !wantsPlaybackRef.current || observed !== attemptRef.current) return;
      const video = videoRef.current;
      if (video?.error && video.error.code !== 2) {
        failPlayback("视频无法播放，格式可能不受支持或文件已不可用");
        return;
      }
      recoverNextRoute();
    }, loadTimeoutMs);
  }, [failPlayback, loadTimeoutMs, recoverNextRoute, videoRef]);

  const selectSource = useCallback(
    (source: string, targetTime: number, label = "正在加载…") => {
      const video = videoRef.current;
      if (!video || closedRef.current) return;
      clearRecoveryTimer();
      const observed = ++attemptRef.current;
      const request = ++playRequestRef.current;
      attemptedSourcesRef.current.add(source);
      pendingSeekRef.current = targetTime;
      lastMediaTimeRef.current = targetTime;
      sourceLoadingLabelRef.current = label;
      if (video.getAttribute("src") !== source || video.error) {
        video.src = source;
        video.load();
      }
      setHasSource(true);
      scheduleLoading(label);
      armRecovery();
      void video.play().catch(error => {
        if (closedRef.current || observed !== attemptRef.current || request !== playRequestRef.current || !wantsPlaybackRef.current) return;
        if ((error as { name?: string })?.name === "AbortError") failPlayback("播放已取消，请重试");
        else if (video.error?.code === 2) recoverNextRoute();
        else failPlayback("无法播放视频，请重试或在电脑端查看");
      });
    },
    [armRecovery, clearRecoveryTimer, failPlayback, recoverNextRoute, scheduleLoading, videoRef],
  );
  selectSourceRef.current = selectSource;

  const startPlayback = useCallback(() => {
    if (closedRef.current) return;
    ++failureTokenRef.current;
    setFailedMessage("");
    attemptedSourcesRef.current.clear();
    const first = safeRoutes[0];
    if (!first) {
      failPlayback("当前没有可用的播放线路，请稍后重试");
      return;
    }
    const video = videoRef.current;
    wantsPlaybackRef.current = true;
    setWantsPlayback(true);
    setEnded(false);
    const resumeAt = video?.ended
      ? 0
      : (pendingSeekRef.current ?? (video && Number.isFinite(video.currentTime) ? video.currentTime : lastMediaTimeRef.current));
    selectSource(first, resumeAt);
  }, [failPlayback, safeRoutes, selectSource, videoRef]);

  const pausePlayback = useCallback(() => {
    wantsPlaybackRef.current = false;
    setWantsPlayback(false);
    ++playRequestRef.current;
    ++failureTokenRef.current;
    sourceLoadingLabelRef.current = "";
    clearRecoveryTimer();
    clearLoadingTimer();
    try {
      videoRef.current?.pause();
    } catch {}
  }, [clearLoadingTimer, clearRecoveryTimer, videoRef]);

  const stopAndClose = useCallback(() => {
    if (closedRef.current) return;
    const video = videoRef.current;
    const lastTime = video?.ended
      ? 0
      : (pendingSeekRef.current ?? (video && Number.isFinite(video.currentTime) ? video.currentTime : lastMediaTimeRef.current));
    closedRef.current = true;
    wantsPlaybackRef.current = false;
    ++attemptRef.current;
    ++playRequestRef.current;
    ++failureTokenRef.current;
    sourceLoadingLabelRef.current = "";
    clearRecoveryTimer();
    clearLoadingTimer();
    releaseVideoElement(video);
    onCloseRef.current(Number.isFinite(lastTime) && lastTime > 0 ? lastTime : 0);
  }, [clearLoadingTimer, clearRecoveryTimer, videoRef]);

  const handleResetState = useCallback(() => {
    closedRef.current = false;
    wantsPlaybackRef.current = false;
    pendingSeekRef.current = initialTime > 0 ? initialTime : null;
    lastMediaTimeRef.current = initialTime > 0 ? initialTime : 0;
    attemptedSourcesRef.current.clear();
    dimsRef.current = dimensions && dimensions.width > 0 && dimensions.height > 0 ? dimensions : { width: 16, height: 9 };
    setWantsPlayback(false);
    setHasSource(false);
    setHasVideoFrame(false);
    setPosterUnavailable(!safePoster);
    setLoadingVisible(false);
    setFailedMessage("");
    setCurrentTime(initialTime > 0 ? initialTime : 0);
    setDuration(0);
    setEnded(false);
  }, [dimensions, initialTime, safePoster]);

  const handlePosterReady = useCallback(() => setPosterUnavailable(false), []);
  const handlePosterFailed = useCallback(() => setPosterUnavailable(true), []);

  useSharedVideoLifecycle({
    open,
    safeRoutes,
    safePoster,
    dimensions,
    videoRef,
    layoutHandleRef,
    dimsRef,
    closedRef,
    onResetState: handleResetState,
    onPosterReady: handlePosterReady,
    onPosterFailed: handlePosterFailed,
    pausePlayback,
    stopAndClose,
    clearRecoveryTimer,
    clearLoadingTimer,
  });

  return {
    safeRoutes,
    safePoster,
    dimsRef,
    closedRef,
    wantsPlaybackRef,
    pendingSeekRef,
    lastMediaTimeRef,
    attemptedSourcesRef,
    sourceLoadingLabelRef,
    seekingRef,
    wantsPlayback,
    hasSource,
    setHasSource,
    hasVideoFrame,
    setHasVideoFrame,
    posterUnavailable,
    loadingVisible,
    loadingLabel,
    failedMessage,
    currentTime,
    setCurrentTime,
    duration,
    setDuration,
    ended,
    setEnded,
    setWantsPlayback,
    clearLoadingTimer,
    clearRecoveryTimer,
    scheduleLoading,
    armRecovery,
    failPlayback,
    recoverNextRoute,
    startPlayback,
    pausePlayback,
    stopAndClose,
  };
}
