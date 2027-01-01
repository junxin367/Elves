// 阶段 4 · 4-5 真机帧率只读诊断采样器（零 React 状态、零隐私字段）：
// 仅按场景（stream / switch_thread / toggle_panel）在 requestAnimationFrame 循环中统计聚合帧率指标
// （totalFrames / droppedFrames / droppedRatio / maxPauseMs），窗口收敛后经 protocol/composer/send-timing::reportFrameMetrics 白名单上报。

import {
  type FrameMetricsClient,
  type FrameMetricsReportInput,
  type FrameMetricsScene,
  detectFrameMetricsClient,
  reportFrameMetrics,
  resolveFrameMetricsVersion,
} from "../../protocol/composer/send-timing";

const EXPECTED_FRAME_MS = 1000 / 60;
const DROPPED_FRAME_GAP_THRESHOLD_MS = 25;
const SWITCH_THREAD_WINDOW_MS = 480;
const TOGGLE_PANEL_SETTLE_MS = 260;
const STREAM_IDLE_FLUSH_MS = 380;
const STREAM_MAX_SEGMENT_MS = 10_000;
const MIN_REPORTABLE_FRAMES = 3;

export interface FrameMetricsReporterOptions {
  readonly getBackend?: () => string;
  readonly getVersion?: () => string;
  readonly getClient?: () => FrameMetricsClient;
  readonly isReadOnly?: () => boolean;
  readonly report?: (input: FrameMetricsReportInput) => boolean;
  readonly now?: () => number;
  readonly requestFrame?: (cb: (ts: number) => void) => number;
  readonly cancelFrame?: (id: number) => void;
  readonly setTimer?: (cb: () => void, ms: number) => unknown;
  readonly clearTimer?: (id: unknown) => void;
  readonly isDocumentVisible?: () => boolean;
}

export interface FrameMetricsReporter {
  readonly notifyStreamActivity: (activeTrackedCount: number) => void;
  readonly notifyThreadSwitched: () => void;
  readonly notifyPanelTogglePhase: (phase: string) => void;
  readonly flushActive: () => void;
  readonly dispose: () => void;
}

interface ActiveSceneWindow {
  scene: FrameMetricsScene;
  backend: string;
  startedAtMs: number;
  lastFrameAtMs: number | null;
  observedFrames: number;
  droppedFrames: number;
  maxPauseMs: number;
  abortedByHidden: boolean;
}

function sanitizeBackendLabel(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (trimmed === "codex" || trimmed === "claude" || trimmed === "antigravity") return trimmed;
  return "unknown";
}

export function createFrameMetricsReporter(options: FrameMetricsReporterOptions = {}): FrameMetricsReporter {
  const readNow = options.now ?? (() => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()));
  const reqFrame =
    options.requestFrame ??
    (typeof globalThis.requestAnimationFrame === "function" ? (cb: (ts: number) => void) => globalThis.requestAnimationFrame(cb) : null);
  const cancelFrame =
    options.cancelFrame ?? (typeof globalThis.cancelAnimationFrame === "function" ? (id: number) => globalThis.cancelAnimationFrame(id) : null);
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>));
  const isVisible = options.isDocumentVisible ?? (() => (typeof document !== "undefined" ? document.visibilityState !== "hidden" : true));
  const emitReport = options.report ?? reportFrameMetrics;

  let disposed = false;
  let activeWindow: ActiveSceneWindow | null = null;
  let rafHandle: number | null = null;
  let settleTimer: unknown = null;

  const stopTimersAndRaf = () => {
    if (rafHandle !== null && cancelFrame) {
      cancelFrame(rafHandle);
    }
    rafHandle = null;
    if (settleTimer !== null) {
      clearTimer(settleTimer);
      settleTimer = null;
    }
  };

  const finalizeCurrentWindow = () => {
    stopTimersAndRaf();
    const win = activeWindow;
    activeWindow = null;
    if (!win || disposed || win.abortedByHidden) return;
    if (options.isReadOnly?.() === true) return;
    const totalFrames = win.observedFrames + win.droppedFrames;
    if (totalFrames < MIN_REPORTABLE_FRAMES) return;
    const droppedFrames = Math.min(totalFrames, win.droppedFrames);
    const droppedRatio = totalFrames > 0 ? Math.min(1, Math.max(0, droppedFrames / totalFrames)) : 0;
    emitReport({
      version: options.getVersion ? resolveFrameMetricsVersion(options.getVersion()) : resolveFrameMetricsVersion(),
      client: options.getClient ? options.getClient() : detectFrameMetricsClient(),
      scene: win.scene,
      backend: win.backend,
      totalFrames,
      droppedFrames,
      droppedRatio,
      maxPauseMs: Math.max(0, win.maxPauseMs),
    });
  };

  const scheduleRafLoop = () => {
    if (disposed || !activeWindow || rafHandle !== null || !reqFrame) return;
    rafHandle = reqFrame(() => {
      rafHandle = null;
      const win = activeWindow;
      if (!win || disposed) return;
      if (!isVisible()) {
        win.abortedByHidden = true;
        stopTimersAndRaf();
        activeWindow = null;
        return;
      }
      const now = readNow();
      win.observedFrames += 1;
      if (win.lastFrameAtMs !== null) {
        const dt = Math.max(0, now - win.lastFrameAtMs);
        if (dt > win.maxPauseMs) {
          win.maxPauseMs = dt;
        }
        if (dt > DROPPED_FRAME_GAP_THRESHOLD_MS) {
          const missed = Math.min(120, Math.max(1, Math.round(dt / EXPECTED_FRAME_MS) - 1));
          win.droppedFrames += missed;
        }
      }
      win.lastFrameAtMs = now;
      if (win.scene === "stream" && now - win.startedAtMs >= STREAM_MAX_SEGMENT_MS) {
        finalizeCurrentWindow();
        return;
      }
      if (activeWindow === win) {
        scheduleRafLoop();
      }
    });
  };

  const armSettleTimer = (delayMs: number) => {
    if (settleTimer !== null) {
      clearTimer(settleTimer);
      settleTimer = null;
    }
    settleTimer = setTimer(() => {
      settleTimer = null;
      finalizeCurrentWindow();
    }, delayMs);
  };

  const startOrExtendScene = (scene: FrameMetricsScene, settleMs: number) => {
    if (disposed || !reqFrame || !isVisible()) return;
    const backend = sanitizeBackendLabel(options.getBackend?.());
    if (activeWindow && activeWindow.scene !== scene) {
      // 交互切换（如流式进行中切会话或开关推栏）先结算上一窗口，再开启当前高优交互采样窗口。
      finalizeCurrentWindow();
    }
    if (!activeWindow) {
      activeWindow = {
        scene,
        backend,
        startedAtMs: readNow(),
        lastFrameAtMs: null,
        observedFrames: 0,
        droppedFrames: 0,
        maxPauseMs: 0,
        abortedByHidden: false,
      };
    } else {
      activeWindow.backend = backend;
    }
    scheduleRafLoop();
    armSettleTimer(settleMs);
  };

  return {
    notifyStreamActivity(activeTrackedCount: number) {
      if (disposed) return;
      if (activeTrackedCount <= 0) {
        if (activeWindow?.scene === "stream") {
          armSettleTimer(120);
        }
        return;
      }
      // 若当前正处于切会话或开关推栏的短窗过渡，不抢占交互场景归类。
      if (activeWindow && activeWindow.scene !== "stream") return;
      startOrExtendScene("stream", STREAM_IDLE_FLUSH_MS);
    },
    notifyThreadSwitched() {
      startOrExtendScene("switch_thread", SWITCH_THREAD_WINDOW_MS);
    },
    notifyPanelTogglePhase(phase: string) {
      if (disposed) return;
      if (phase === "entering" || phase === "closing") {
        startOrExtendScene("toggle_panel", TOGGLE_PANEL_SETTLE_MS);
      } else if (activeWindow?.scene === "toggle_panel") {
        armSettleTimer(80);
      }
    },
    flushActive() {
      finalizeCurrentWindow();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopTimersAndRaf();
      activeWindow = null;
    },
  };
}
