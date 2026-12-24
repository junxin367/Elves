import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { activityGroupCacheApi } from "../workspaceViewProjectors";
import {
  type ActivitySmoothedDisplayOptions,
  type ExitingTitleGhost,
  hasActivityDisplayStateChanged,
  nowTimestampMs,
  resolveActivityCrossfadeFallbackMs,
  resolveActivityExitStartOpacity,
  resolveActivityExitingTitleWidthPx,
  shouldCrossfadeActivityTitle,
  shouldResetActivityDwellTimer,
} from "./activityStreamModel";
import {
  type ActivityDisplayState,
  type ActivityPresentation,
  computeActivityDisplayTransition,
  flushPendingActivityTransition,
  summarizeActivitySteps,
} from "./conversationModel";
import { isDocumentPageHidden } from "./MessageItemViews";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface TitleCrossfadeState {
  readonly seq: number;
  readonly ghost: ExitingTitleGhost | null;
  readonly entering: boolean;
}

const INITIAL_TITLE_CROSSFADE: TitleCrossfadeState = Object.freeze({
  seq: 0,
  ghost: null,
  entering: false,
});

export function useActivitySmoothedDisplay({
  groupId,
  blockId,
  steps,
  running,
  preferActiveTool,
  pausedForApproval,
  reducedMotion,
  isHistoryOnly = false,
  titleMeasureRef,
  groupRef,
}: ActivitySmoothedDisplayOptions) {
  const [pageHidden, setPageHidden] = useState(() => isDocumentPageHidden());
  const targetPresentation = useMemo(() => summarizeActivitySteps(steps, running, { preferActiveTool }), [steps, running, preferActiveTool]);
  const [displayState, setDisplayState] = useState<ActivityDisplayState>(() =>
    activityGroupCacheApi.initCommandState(groupId, blockId, targetPresentation, nowTimestampMs(), pausedForApproval),
  );
  const [titleCrossfade, setTitleCrossfade] = useState<TitleCrossfadeState>(INITIAL_TITLE_CROSSFADE);

  const scopeKey = `${groupId}\0${blockId}`;
  const mountedRef = useRef(true);
  const prevScopeKeyRef = useRef(scopeKey);
  const prevHistoryOnlyRef = useRef(isHistoryOnly);
  const displayStateRef = useRef(displayState);
  const dwellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDueAtRef = useRef(0);
  const crossfadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const crossfadeSeqRef = useRef(0);
  const latestRuntimeRef = useRef({ groupId, blockId, scopeKey, reducedMotion, pageHidden, isHistoryOnly });

  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncHidden = () => setPageHidden(isDocumentPageHidden(document));
    syncHidden();
    document.addEventListener("visibilitychange", syncHidden);
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver === "function" && document.documentElement) {
      observer = new MutationObserver(syncHidden);
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-page-hidden"] });
    }
    return () => {
      document.removeEventListener("visibilitychange", syncHidden);
      observer?.disconnect();
    };
  }, []);

  const clearDwellTimer = () => {
    if (dwellTimerRef.current !== null) {
      clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
    pendingDueAtRef.current = 0;
  };

  const clearCrossfadeTimer = () => {
    if (crossfadeTimerRef.current !== null) {
      clearTimeout(crossfadeTimerRef.current);
      crossfadeTimerRef.current = null;
    }
  };

  const clearCrossfadeVisual = () => {
    clearCrossfadeTimer();
    setTitleCrossfade(prev => (prev.ghost || prev.entering ? { seq: prev.seq, ghost: null, entering: false } : prev));
  };

  const completeCrossfadeSeq = (targetSeq: number) => {
    if (crossfadeSeqRef.current !== targetSeq) return;
    clearCrossfadeTimer();
    setTitleCrossfade(prev => (prev.seq === targetSeq && (prev.ghost || prev.entering) ? { seq: prev.seq, ghost: null, entering: false } : prev));
  };

  const completeExitingGhostSeq = (targetSeq: number) => {
    setTitleCrossfade(prev => (prev.seq === targetSeq && prev.ghost ? { ...prev, ghost: null } : prev));
  };

  // 与下方过渡 effect 同处 layout 阶段：保证 [blockId, groupId] 切换时先冲刷旧组并清理旧定时器，
  // 绝不出现旧被动 useEffect 清理晚于新 layout effect 执行从而污染新组缓存或误杀新定时器的竞态。
  useIsomorphicLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearDwellTimer();
      displayStateRef.current = activityGroupCacheApi.flushOnUnmount(groupId, blockId, displayStateRef.current, nowTimestampMs());
      clearCrossfadeTimer();
    };
  }, [blockId, groupId]);

  useIsomorphicLayoutEffect(() => {
    latestRuntimeRef.current = { groupId, blockId, scopeKey, reducedMotion, pageHidden, isHistoryOnly };

    const triggerCrossfade = (
      prevCommitted: ActivityPresentation | null | undefined,
      nextCommitted: ActivityPresentation | null | undefined,
      crossfadeMs: number,
    ) => {
      clearCrossfadeTimer();
      const latest = latestRuntimeRef.current;
      const hiddenNow = latest.pageHidden || isDocumentPageHidden();
      const groupEl = groupRef?.current;
      // 切离设置页或隐藏侧边标签时 DOM 仍挂载但祖先 hidden（display: none），此时跳过淡换避免切回重播旧残影。
      const containerHidden = Boolean(
        groupEl && (groupEl.isConnected === false || (typeof groupEl.getClientRects === "function" && groupEl.getClientRects().length === 0)),
      );
      if (
        crossfadeMs <= 0 ||
        latest.reducedMotion ||
        hiddenNow ||
        containerHidden ||
        latest.isHistoryOnly ||
        !prevCommitted?.text ||
        !shouldCrossfadeActivityTitle(prevCommitted, nextCommitted)
      ) {
        setTitleCrossfade(prev => (prev.ghost || prev.entering ? { seq: prev.seq, ghost: null, entering: false } : prev));
        return;
      }
      const rawWidth = titleMeasureRef.current ? titleMeasureRef.current.getBoundingClientRect().width : 0;
      const groupWidth = groupEl ? groupEl.getBoundingClientRect().width : 0;
      const widthPx = resolveActivityExitingTitleWidthPx(rawWidth, groupWidth);
      const unitEl = titleMeasureRef.current?.parentElement ?? null;
      let measuredOpacity: number | null = null;
      if (titleMeasureRef.current && typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
        const unitStyle = unitEl ? window.getComputedStyle(unitEl) : null;
        const wipeRaw = unitStyle?.getPropertyValue("--command-group-wipe-p").trim() ?? "";
        const wipeProgress = wipeRaw ? Number.parseFloat(wipeRaw) : Number.NaN;
        if (unitEl?.classList.contains("is-entering") && Number.isFinite(wipeProgress) && wipeProgress <= -44) {
          // 入场延迟 120ms 内柔边遮罩仍在 -48%～-44% 隐身段，此时被打断直接跳过虚假残影避免闪现未见文案。
          measuredOpacity = 0;
        } else {
          const parsed = Number.parseFloat(window.getComputedStyle(titleMeasureRef.current).opacity);
          if (Number.isFinite(parsed)) measuredOpacity = parsed;
        }
      }
      const startOpacity = resolveActivityExitStartOpacity(measuredOpacity);
      const nextSeq = crossfadeSeqRef.current + 1;
      crossfadeSeqRef.current = nextSeq;
      // 用户确认 N1-D 840ms 档（2026-12-23）：为离场与入场「标题+箭头」单元分配单调递增 key，配合 motion-conversation.css
      // 的 @keyframes command-group-wipe-out（560ms）/ command-group-wipe-in（延迟 120ms 后 680ms）48% 宽柔边扫换；
      // 保留 prevCommitted.active 以防运行态旧标题退场瞬间熄灰闪烁。
      setTitleCrossfade({
        seq: nextSeq,
        ghost:
          startOpacity > 0 ? { id: nextSeq, text: prevCommitted.text, kind: prevCommitted.kind, active: prevCommitted.active, widthPx, startOpacity } : null,
        entering: true,
      });
      crossfadeTimerRef.current = setTimeout(() => {
        crossfadeTimerRef.current = null;
        if (!mountedRef.current) return;
        setTitleCrossfade(prev => (prev.seq === nextSeq ? { seq: prev.seq, ghost: null, entering: false } : prev));
      }, resolveActivityCrossfadeFallbackMs(crossfadeMs));
    };

    const historyModeChanged = prevHistoryOnlyRef.current !== isHistoryOnly;
    prevHistoryOnlyRef.current = isHistoryOnly;

    // 同一 CommandGroupBlock 复用但 groupId / blockId 切换时，同步重初始化并清零残影，防止遗留旧组状态。
    if (prevScopeKeyRef.current !== scopeKey) {
      prevScopeKeyRef.current = scopeKey;
      clearDwellTimer();
      clearCrossfadeVisual();
      const reinit = activityGroupCacheApi.initCommandState(groupId, blockId, targetPresentation, nowTimestampMs(), pausedForApproval);
      displayStateRef.current = reinit;
      setDisplayState(reinit);
      return;
    }

    const prevState = displayStateRef.current;
    const prevCommitted = prevState.committed;
    const effectiveHidden = pageHidden || isDocumentPageHidden();
    const transition = computeActivityDisplayTransition({
      current: prevState,
      target: targetPresentation,
      nowMs: nowTimestampMs(),
      reducedMotion,
      pageHidden: effectiveHidden || isHistoryOnly || historyModeChanged,
      pausedForApproval,
      gapKey: targetPresentation.itemId,
    });

    displayStateRef.current = transition.nextState;
    activityGroupCacheApi.persistCommandState(groupId, blockId, transition.nextState);

    if (transition.action === "schedule-wait" && transition.waitMs > 0) {
      // 对齐 6072e9be6 activity.js:249：到期差值 <=10ms 时复用原定时器做尾帧合并，避免高频重渲染重建定时器。
      const desiredDueAt = transition.nextState.pendingDueAtMs;
      if (shouldResetActivityDwellTimer(dwellTimerRef.current !== null, pendingDueAtRef.current, desiredDueAt)) {
        clearDwellTimer();
        pendingDueAtRef.current = desiredDueAt;
        const scheduledScopeKey = scopeKey;
        dwellTimerRef.current = setTimeout(() => {
          dwellTimerRef.current = null;
          pendingDueAtRef.current = 0;
          const latest = latestRuntimeRef.current;
          if (!mountedRef.current || latest.scopeKey !== scheduledScopeKey) return;
          const beforeFlush = displayStateRef.current.committed;
          const suppressFade = latest.reducedMotion || latest.pageHidden || isDocumentPageHidden() || latest.isHistoryOnly;
          const flushed = flushPendingActivityTransition(displayStateRef.current, nowTimestampMs(), suppressFade);
          displayStateRef.current = flushed.nextState;
          activityGroupCacheApi.persistCommandState(latest.groupId, latest.blockId, flushed.nextState);
          setDisplayState(flushed.nextState);
          if (flushed.action === "commit-crossfade" && !suppressFade) {
            triggerCrossfade(beforeFlush, flushed.nextState.committed, flushed.crossfadeMs);
          } else if (flushed.action === "commit-immediate" || flushed.action === "commit-inline" || suppressFade) {
            clearCrossfadeVisual();
          }
        }, transition.waitMs);
      }
      return;
    }

    clearDwellTimer();
    if (transition.action !== "noop" || hasActivityDisplayStateChanged(prevState, transition.nextState)) {
      setDisplayState(transition.nextState);
    }

    if (transition.action === "commit-crossfade") {
      triggerCrossfade(prevCommitted, transition.nextState.committed, transition.crossfadeMs);
      return;
    }
    if (transition.action === "commit-immediate" || transition.action === "commit-inline") {
      clearCrossfadeVisual();
    }
  }, [blockId, groupId, scopeKey, targetPresentation, reducedMotion, pageHidden, pausedForApproval, isHistoryOnly, titleMeasureRef, groupRef]);

  return {
    committed: displayState.committed ?? targetPresentation,
    exitingGhost: titleCrossfade.ghost,
    titleSeq: titleCrossfade.seq,
    enteringActive: titleCrossfade.entering,
    completeCrossfadeSeq,
    completeExitingGhostSeq,
  };
}
