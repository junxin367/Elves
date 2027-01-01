import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { statusTypeOf } from "../../../../../assets/harness/session-status.js";
import { SESSION_STORE_SYNCING_ERROR_CODE, isSessionStoreSyncingError } from "../../protocol/core/store";
import { isMissingThreadError } from "../../protocol/session/related";
import { isThreadSliceActive, workspaceStores } from "../../stores";
import { useThreadStructure } from "../../stores/threadStructure";
import type { WorkspaceCopyCommands } from "../clipboard/workspaceCopyCommands";
import { executeMissingThreadRecheck } from "../conversation/ConversationPaneHelpers";
import {
  type ComposerModelCapability,
  type ConversationBackend,
  ConversationPane,
  type ConversationPaneProps,
  createConversationPaneIdentity,
} from "../conversation/index";
import { useLocalFileContextMenu } from "../localFileMenuController";
import { type ConversationController, createConversationController } from "../runtime/conversationController";
import type { ReaderController } from "../runtime/readerController";
import type { RuntimeTransport } from "../runtime/runtimeTransport";
import { useTranscriptProjectionCache } from "../transcriptProjectionCache";
import { inferConversationBackend, readNonEmptyString } from "../workspaceViewProjectors";
import type { ReaderSessionSlotContext } from "./ReaderExtensionViews";
import { formatDurationCompact } from "./readerModels";
import type { ReaderSubagentData } from "./readerTypes";
import { type SessionSlidePreloadHandle, createSessionSlidePreloadHandle, useSessionSlidePreloadSnapshot } from "./sessionSlidePreload";
import { createReaderControllerTransport } from "./SideSessionViewParts";

const UNIX_SECONDS_UPPER_LIMIT = 1e11;

function normalizeTimestampMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value < UNIX_SECONDS_UPPER_LIMIT ? Math.round(value * 1000) : Math.round(value);
}

/**
 * 计算子智能体详情顶部 36px 元信息条右侧的执行时间毫秒数：
 * - 运行/等待态优先使用 startedAtMs 实时续计，其次使用 elapsedMs + 采样经过时间，最后回退轮次最早 startedAtMs；
 * - 终态优先使用 completedAtMs - startedAtMs，其次回退轮次耗时（durationMs 累加或起止跨度），再回退冻结的 elapsedMs / updatedAtMs - startedAtMs；
 * - 无可靠时间证据时返回 null，避免伪造 0s。
 */
export function resolveSubagentDetailElapsedMs(params: {
  readonly subagentData?: Pick<ReaderSubagentData, "startedAtMs" | "completedAtMs" | "updatedAtMs" | "elapsedMs"> | null;
  readonly turns?: ReadonlyArray<unknown> | null;
  readonly live: boolean;
  readonly nowMs: number;
  readonly sampledAtMs: number;
}): number | null {
  const { subagentData, turns, live, nowMs, sampledAtMs } = params;
  const startedAt = normalizeTimestampMs(subagentData?.startedAtMs);
  const completedAt = normalizeTimestampMs(subagentData?.completedAtMs);
  const updatedAt = normalizeTimestampMs(subagentData?.updatedAtMs);
  const elapsedMs =
    typeof subagentData?.elapsedMs === "number" && Number.isFinite(subagentData.elapsedMs) && subagentData.elapsedMs >= 0 ? subagentData.elapsedMs : null;

  let turnMinStart: number | null = null;
  let turnMaxEnd: number | null = null;
  let turnDurationSum = 0;
  let hasTurnDuration = false;
  if (Array.isArray(turns)) {
    for (const rawTurn of turns) {
      if (!rawTurn || typeof rawTurn !== "object") continue;
      const turn = rawTurn as Record<string, unknown>;
      const tStart = normalizeTimestampMs(turn.startedAtMs);
      const tEnd = normalizeTimestampMs(turn.completedAtMs);
      if (tStart !== null && (turnMinStart === null || tStart < turnMinStart)) turnMinStart = tStart;
      if (tEnd !== null && (turnMaxEnd === null || tEnd > turnMaxEnd)) turnMaxEnd = tEnd;
      if (typeof turn.durationMs === "number" && Number.isFinite(turn.durationMs) && turn.durationMs >= 0) {
        turnDurationSum += turn.durationMs;
        hasTurnDuration = true;
      }
    }
  }

  if (live) {
    if (startedAt !== null) return Math.max(0, nowMs - startedAt);
    if (elapsedMs !== null) return Math.max(0, elapsedMs + Math.max(0, nowMs - sampledAtMs));
    if (turnMinStart !== null) return Math.max(0, nowMs - turnMinStart);
    return null;
  }

  if (completedAt !== null && startedAt !== null && completedAt >= startedAt) {
    return completedAt - startedAt;
  }
  if (hasTurnDuration) return turnDurationSum;
  if (turnMaxEnd !== null && turnMinStart !== null && turnMaxEnd >= turnMinStart) {
    return turnMaxEnd - turnMinStart;
  }
  if (elapsedMs !== null) return elapsedMs;
  if (updatedAt !== null && startedAt !== null && updatedAt >= startedAt) {
    return updatedAt - startedAt;
  }
  return null;
}

export interface SubagentSessionViewProps {
  readonly context: ReaderSessionSlotContext;
  readonly transport: RuntimeTransport;
  readonly reader?: ReaderController;
  readonly authEpoch?: number;
  readonly workspaceOpenInSupported?: boolean;
  readonly workspaceFileCapabilities?: boolean;
  readonly workspacePathsExistSupported?: boolean;
  readonly explorerIconFallback?: string | null;
  readonly parentThreadId?: string | null;
  readonly workspaceCwd?: string;
  readonly workspaceLinuxCwd?: string | null;
  readonly wslDistribution?: string | null;
  readonly fallbackBackend: ConversationBackend;
  readonly fallbackInstanceId: string;
  readonly fallbackInstanceLabel: string;
  readonly fallbackModelId: string;
  readonly fallbackReasoningEffort: string;
  readonly models: ReadonlyArray<ComposerModelCapability>;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly transportConnected?: boolean;
  readonly onOpenIndependentWindow?: (path: string, line?: number | null) => void;
  readonly copyCommands?: WorkspaceCopyCommands;
  readonly onCopyText?: (value: string) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  /** 按 6072e9be6 恢复（LP-0191）：旧位置 scripts/quote-references.test.mjs:2441；只读子智能体跨面板划词引用至主会话编辑区。 */
  readonly onQuoteMessage?: ConversationPaneProps["onQuoteMessage"];
  readonly inMobileFullScreen?: boolean;
  readonly collectedQuoteCount?: number;
  readonly onReturnToConversationFromMobileScreen?: () => void;
  readonly onHistoryCommitted?: (threadId: string) => boolean;
}

// 用户要求 Codex 仅保留服务模式；关联会话统一每 2 秒只读补齐，隐藏或离页时停止，不恢复执行。（LP-0167 按 6072e9be6 恢复）
export const SUBAGENT_POLL_INTERVAL_MS = 2000;

export interface SubagentReadPollState {
  readonly threadId: string;
  readonly visible: boolean;
  readonly connected: boolean;
}

export interface SubagentReadPollControllerOptions {
  readonly intervalMs?: number;
  readonly isDocumentHidden?: () => boolean;
  readonly readThread: (threadId: string) => Promise<unknown> | unknown;
  readonly onReadError?: (error: unknown, threadId: string) => void;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

// 按 6072e9be6 恢复（LP-0167）：旧位置 assets/harness/features/session/related.js:440-470 & 03-files-subagents-filters.case.mjs:1471,1569；
// Claude 原生子代理与服务子智能体仅在当前可见只读页、连接在线且页面未隐藏时按 2000ms 串行只读补读，切换/离开/隐藏后立即停表且旧回调不再刷新。
export function createSubagentReadPollController(options: SubagentReadPollControllerOptions) {
  const intervalMs = typeof options.intervalMs === "number" && options.intervalMs > 0 ? options.intervalMs : SUBAGENT_POLL_INTERVAL_MS;
  const isDocumentHidden = options.isDocumentHidden ?? (() => (typeof document !== "undefined" ? Boolean(document.hidden) : false));
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let disposed = false;
  let generation = 0;
  let timer: unknown = null;
  let inFlight = false;
  let state: SubagentReadPollState = { threadId: "", visible: false, connected: false };

  const stopTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const canPoll = (s: SubagentReadPollState): boolean => !disposed && s.visible && s.connected && Boolean(s.threadId) && !isDocumentHidden();

  const scheduleNext = () => {
    if (!canPoll(state) || timer !== null || inFlight) return;
    const reqGen = generation;
    const reqThreadId = state.threadId;
    timer = setTimer(async () => {
      timer = null;
      if (disposed || reqGen !== generation || state.threadId !== reqThreadId || !canPoll(state)) return;
      inFlight = true;
      try {
        await options.readThread(reqThreadId);
      } catch (error) {
        options.onReadError?.(error, reqThreadId);
      } finally {
        inFlight = false;
      }
      if (!disposed && reqGen === generation && state.threadId === reqThreadId && canPoll(state)) {
        scheduleNext();
      }
    }, intervalMs);
  };

  const sync = (next: SubagentReadPollState) => {
    const normalized: SubagentReadPollState = {
      threadId: typeof next.threadId === "string" ? next.threadId.trim() : "",
      visible: Boolean(next.visible),
      connected: Boolean(next.connected),
    };
    const identityChanged = normalized.threadId !== state.threadId;
    const eligibleBefore = canPoll(state);
    state = normalized;
    const eligibleNow = canPoll(state);
    if (identityChanged || !eligibleNow) {
      generation += 1;
      stopTimer();
    }
    if (eligibleNow && (!eligibleBefore || identityChanged || timer === null)) {
      scheduleNext();
    }
  };

  const handleVisibilityChange = () => {
    if (isDocumentHidden()) {
      generation += 1;
      stopTimer();
      return;
    }
    if (canPoll(state)) {
      scheduleNext();
    }
  };

  const dispose = () => {
    disposed = true;
    generation += 1;
    stopTimer();
  };

  return { sync, handleVisibilityChange, dispose };
}

function createSubagentSlideController(params: {
  readonly transport: RuntimeTransport;
  readonly tabId: string;
  readonly threadId: string;
  readonly fallbackBackend: ConversationBackend;
  readonly fallbackInstanceId: string;
  readonly getOnHistoryCommitted: () => ((threadId: string) => boolean) | undefined;
}): ConversationController {
  const { transport, tabId, threadId, fallbackBackend, fallbackInstanceId, getOnHistoryCommitted } = params;
  const initialRaw = threadId ? (workspaceStores.threadLive.getState().byThreadId[threadId]?.thread as Record<string, unknown> | undefined) : undefined;
  const rawKind = readNonEmptyString(initialRaw?.backend) ?? readNonEmptyString(initialRaw?.sessionType);
  const initialBackend = rawKind ? inferConversationBackend(rawKind) : fallbackBackend;
  const initialInstanceId = readNonEmptyString(initialRaw?.instanceId) ?? fallbackInstanceId;
  return createConversationController({
    transport: createReaderControllerTransport(transport, { isReadOnly: () => true }),
    paneKind: "subagent",
    paneId: `subagent-pane-${threadId || tabId}`,
    initialThreadId: threadId || null,
    backend: initialBackend,
    instanceId: initialInstanceId,
    onHistoryCommitted: tid => getOnHistoryCommitted()?.(tid) ?? false,
  });
}

async function runSubagentSlideLoad(params: {
  readonly threadId: string;
  readonly force: boolean;
  readonly preloadHandle: SessionSlidePreloadHandle;
  readonly subagentController: ConversationController;
}): Promise<void> {
  const { threadId, force, preloadHandle, subagentController } = params;
  if (!threadId) return;
  const hasTurns = Boolean(workspaceStores.threadLive.getState().byThreadId[threadId]?.turns?.length);
  const seq = preloadHandle.beginLoad(threadId, { force, hasTurns });
  if (!seq) return;
  try {
    await subagentController.reloadThread(threadId);
    preloadHandle.markLoaded(seq, threadId);
  } catch (err) {
    if (isMissingThreadError(err, threadId)) {
      preloadHandle.markMissing(seq, threadId, err instanceof Error ? err.message : "");
    } else {
      preloadHandle.markError(
        seq,
        threadId,
        err instanceof Error ? err.message : "读取子智能体会话失败",
        isSessionStoreSyncingError(err) ? SESSION_STORE_SYNCING_ERROR_CODE : null,
      );
    }
  } finally {
    preloadHandle.finishLoad(seq);
  }
}

/**
 * 右侧多标签面板与手机整页共用的只读子智能体详情视图（同文档 ConversationPane 内核）：
 * - 独立通过 conversation.reloadThread(threadId) 拉取子智能体历史并订阅共享 liveStore，不切换主会话选中态或改写主草稿；
 * - 用户要求（阶段 1 返工 F10）：桌面右侧面板首次滑开期间（deferContentMount=true）立即由外层控制器发起读历史请求，
 *   但延迟到滑到位后再挂载正文 ConversationPane，既保持滑到位前新增元素 <= 60，又避免晚 0.3 秒才发请求；
 * - 强制以 paneKind="subagent" + readOnly=true 实例化 ConversationPane，自动展示 36px SubagentMetaHeader 与只读正文，隐藏输入框、编辑与 Fork；
 * - 兼容 PC 右侧标签页与手机独立整页，点击文件引用交由所属子智能体上下文打开。
 */
export function SubagentSessionView(props: SubagentSessionViewProps) {
  const { context, transport, fallbackBackend, fallbackInstanceId, onHistoryCommitted } = props;
  const { threadId, visible, tab, deferContentMount = false } = context;
  const [preloadHandle] = useState(createSessionSlidePreloadHandle);
  const [initialDefaults] = useState(() => ({ backend: fallbackBackend, instanceId: fallbackInstanceId }));
  const onHistoryCommittedRef = useRef(onHistoryCommitted);

  useLayoutEffect(() => {
    onHistoryCommittedRef.current = onHistoryCommitted;
  }, [onHistoryCommitted]);

  // 为当前只读子智能体标签实例化独立 paneKind="subagent" 的 ConversationController：
  // 独立维护 bindingEpoch / activeReads，绝不与主会话抢占读槽位、不触发主会话 stale 丢弃，也不改动主会话选中态。
  const subagentController = useMemo(
    () =>
      createSubagentSlideController({
        transport,
        tabId: tab.id,
        threadId,
        fallbackBackend: initialDefaults.backend,
        fallbackInstanceId: initialDefaults.instanceId,
        getOnHistoryCommitted: () => onHistoryCommittedRef.current,
      }),
    [initialDefaults, tab.id, threadId, transport],
  );

  useEffect(() => {
    return () => {
      subagentController.dispose();
    };
  }, [subagentController]);

  const loadSubagentThread = useCallback(
    (force = false) => runSubagentSlideLoad({ threadId, force, preloadHandle, subagentController }),
    [preloadHandle, subagentController, threadId],
  );

  useEffect(() => {
    preloadHandle.syncThreadId(threadId);
    if (!visible || !threadId) return;
    const snap = preloadHandle.getSnapshot();
    if (snap.loadedThreadId === threadId || snap.inFlightThreadId === threadId) return;
    void loadSubagentThread(false);
  }, [loadSubagentThread, preloadHandle, threadId, visible]);

  if (deferContentMount) {
    return null;
  }

  return <SubagentSessionBody {...props} subagentController={subagentController} preloadHandle={preloadHandle} loadSubagentThread={loadSubagentThread} />;
}

interface SubagentSessionBodyProps extends SubagentSessionViewProps {
  readonly subagentController: ConversationController;
  readonly preloadHandle: SessionSlidePreloadHandle;
  readonly loadSubagentThread: (force?: boolean) => Promise<void>;
}

/** 可见只读子智能体页每 2000ms 串行只读补读，隐藏/离开/断线即停表。（LP-0167 按 6072e9be6 恢复） */
function useSubagentReadPoll(params: {
  readonly threadId: string;
  readonly visible: boolean;
  readonly connected: boolean;
  readonly subagentController: ConversationController;
  readonly preloadHandle: SessionSlidePreloadHandle;
}): void {
  const { threadId, visible, connected, subagentController, preloadHandle } = params;
  const pollControllerRef = useRef<ReturnType<typeof createSubagentReadPollController> | null>(null);
  useEffect(() => {
    const controller = createSubagentReadPollController({
      intervalMs: SUBAGENT_POLL_INTERVAL_MS,
      readThread: async id => {
        await subagentController.reloadThread(id);
        preloadHandle.markPolledLoaded(id);
      },
      onReadError: (err, id) => {
        if (isMissingThreadError(err, id)) {
          preloadHandle.setMissingState(id, {
            missing: true,
            checking: false,
            reason: err instanceof Error ? err.message : "",
          });
        }
      },
    });
    pollControllerRef.current = controller;
    const onVisibilityChange = () => controller.handleVisibilityChange();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      controller.dispose();
      if (pollControllerRef.current === controller) {
        pollControllerRef.current = null;
      }
    };
  }, [preloadHandle, subagentController]);

  useEffect(() => {
    pollControllerRef.current?.sync({
      threadId: threadId || "",
      visible,
      connected,
    });
  }, [connected, threadId, visible]);
}

function SubagentSessionBody(props: SubagentSessionBodyProps) {
  const {
    context,
    transport,
    fallbackBackend,
    fallbackInstanceId,
    fallbackInstanceLabel,
    fallbackModelId,
    fallbackReasoningEffort,
    models,
    isDesktopClient,
    isAndroidContainer,
    transportConnected = true,
    copyCommands,
    onCopyText,
    onQuoteMessage,
    inMobileFullScreen,
    collectedQuoteCount,
    onReturnToConversationFromMobileScreen,
    subagentController,
    preloadHandle,
    loadSubagentThread,
  } = props;
  const { threadId, visible, tab, onOpenFile } = context;
  // 阶段 2-1：子智能体会话订阅结构切片，流式输出的正文文字由 MessageTextBubble 独立订阅。
  const threadSlice = useThreadStructure(threadId);
  const { loading, errorMessage, errorCode, missingState } = useSessionSlidePreloadSnapshot(preloadHandle);
  const transportConnectedRef = useRef(transportConnected);
  useLayoutEffect(() => {
    transportConnectedRef.current = transportConnected;
  }, [transportConnected]);

  const rawThread = threadSlice?.thread as Record<string, unknown> | undefined;
  const backend = useMemo<ConversationBackend>(() => {
    const rawKind = readNonEmptyString(rawThread?.backend) ?? readNonEmptyString(rawThread?.sessionType);
    return rawKind ? inferConversationBackend(rawKind) : fallbackBackend;
  }, [fallbackBackend, rawThread?.backend, rawThread?.sessionType]);
  const instanceId = readNonEmptyString(rawThread?.instanceId) ?? fallbackInstanceId;

  useEffect(() => {
    subagentController.syncPaneBackend(backend, instanceId);
  }, [backend, instanceId, subagentController]);

  const handleRecheckMissing = useCallback(async () => {
    if (!threadId) return;
    await executeMissingThreadRecheck({
      checking: missingState.checking,
      paneOnline: transportConnectedRef.current,
      currentReason: missingState.reason,
      reloadThread: async () => {
        await subagentController.reloadThread(threadId);
        preloadHandle.markPolledLoaded(threadId);
      },
      onStateChange: next => preloadHandle.setMissingState(threadId, next),
    });
  }, [missingState.checking, missingState.reason, preloadHandle, subagentController, threadId]);

  useSubagentReadPoll({
    threadId: threadId || "",
    visible,
    connected: transportConnected,
    subagentController,
    preloadHandle,
  });

  const instanceDisplayName = readNonEmptyString(rawThread?.instanceName) ?? fallbackInstanceLabel;
  const selectedModelId = readNonEmptyString(rawThread?.model) ?? fallbackModelId;
  const reasoningEffort = readNonEmptyString(rawThread?.reasoningEffort) ?? fallbackReasoningEffort;

  const pane = useMemo(
    () =>
      createConversationPaneIdentity({
        paneId: `subagent-pane-${threadId || tab.id}`,
        paneKind: "subagent",
        threadId: threadId || null,
        backend,
        instanceId,
        capabilityOverrides: { readOnly: true },
      }),
    [backend, instanceId, tab.id, threadId],
  );

  // 按 6072e9be6 恢复（LP-0004）：旧位置 assets/harness/features/messages/edited-files.js:16-30,427；透传子智能体线程工作目录以相对路径渲染已编辑文件卡。
  const threadCwd = readNonEmptyString(rawThread?.cwd);
  const subagentCwd = threadCwd || props.workspaceCwd || "";
  const subagentLinuxCwd = threadCwd
    ? typeof rawThread?.linuxCwd === "string"
      ? rawThread.linuxCwd
      : null
    : typeof rawThread?.linuxCwd === "string"
      ? rawThread.linuxCwd
      : (props.workspaceLinuxCwd ?? null);
  const subagentWslDistro = threadCwd
    ? typeof rawThread?.wslDistribution === "string"
      ? rawThread.wslDistribution
      : null
    : typeof rawThread?.wslDistribution === "string"
      ? rawThread.wslDistribution
      : (props.wslDistribution ?? null);
  const parentFromScope = context.scopeKey.startsWith("thread:") ? context.scopeKey.slice(7) : null;
  const effectiveParentId = parentFromScope || props.parentThreadId || null;
  const readerIdentity = useMemo(
    () => ({ scopeKey: context.scopeKey, threadId: effectiveParentId || threadId }),
    [context.scopeKey, effectiveParentId, threadId],
  );
  const noopReader = useMemo(
    () =>
      ({
        loadOpenInTargets: async () => ({ targets: [], root: "" }),
        openInApplication: async () => {},
      }) as unknown as ReaderController,
    [],
  );
  const workspacePathsExistSupported = props.workspacePathsExistSupported === true;
  const subagentFileMenu = useLocalFileContextMenu({
    scopeKey: context.scopeKey,
    authEpoch: props.authEpoch ?? 0,
    readerIdentity,
    workspaceCwd: subagentCwd,
    workspaceLinuxCwd: subagentLinuxCwd,
    wslDistribution: subagentWslDistro,
    isDesktopClient: isDesktopClient === true,
    isAndroidContainer: isAndroidContainer === true,
    workspaceOpenIn: props.workspaceOpenInSupported === true,
    workspaceFileCapabilities: props.workspaceFileCapabilities !== false,
    workspacePathsExist: workspacePathsExistSupported,
    explorerIconFallback: props.explorerIconFallback ?? null,
    readOnly: true,
    creating: false,
    selectedThreadId: threadId,
    selectedProjectId: null,
    parentThreadId: effectiveParentId,
    viewKind: "subagent",
    skipGlobalOpenListener: true,
    transport,
    reader: props.reader ?? noopReader,
    onOpenFile: (filePath, line) => onOpenFile?.(filePath, line ?? null),
    onOpenIndependentWindow: props.onOpenIndependentWindow,
    onQuoteFileMention: () => {},
    onCopyText: text => {
      if (copyCommands) void copyCommands.copyPlainText(text);
      else onCopyText?.(text);
    },
    onShowNotice: (msg, isError) => props.onNotice?.(msg, isError),
  });
  const subagentScopeKey = threadId ? `${context.scopeKey}:subagent:${threadId}` : null;
  const verifyImplicitFileRefs = Boolean(workspacePathsExistSupported && subagentFileMenu.canVerifyPaths() && threadId && subagentScopeKey);
  const rawThreadStatus = statusTypeOf(rawThread?.status);
  const isTerminalThread = ["completed", "failed", "interrupted", "cancelled", "canceled", "stopped", "idle"].includes(rawThreadStatus);
  const isRunning = isThreadSliceActive(threadSlice) || (!isTerminalThread && tab.subagentData?.status === "active");
  // 阶段 3.1 返工（R4）：显式透传隔离 threadId、viewKind="subagent" 与 threadRunning，杜绝子智能体撞入匿名水位并严禁把 nowMs 放入依赖。
  const subagentWaveThreadId = threadId || subagentScopeKey || tab.id;
  const projectionCache = useTranscriptProjectionCache(4);
  const subagentAuthEpoch = props.authEpoch ?? 0;
  const subagentTurns = threadSlice?.turns;
  const subagentSessionPlan = threadSlice?.sessionPlan;
  const items = useMemo(
    () =>
      projectionCache.project({
        authEpoch: subagentAuthEpoch,
        threadId: subagentWaveThreadId,
        creating: false,
        turns: subagentTurns,
        inlineError: null,
        projectOptions: {
          backend,
          threadId: subagentWaveThreadId,
          viewKind: "subagent",
          threadRunning: isRunning,
          sessionPlan: subagentSessionPlan,
          cwd: threadCwd,
        },
      }),
    [backend, isRunning, projectionCache, subagentAuthEpoch, subagentSessionPlan, subagentTurns, subagentWaveThreadId, threadCwd],
  );
  const isLiveTiming = isRunning || (!isTerminalThread && tab.subagentData?.status === "waiting");
  const timingBasisKey = `${threadId || tab.id}:${tab.subagentData?.startedAtMs ?? ""}:${tab.subagentData?.elapsedMs ?? ""}`;
  const timingSampleRef = useRef<{ key: string; sampledAtMs: number }>({ key: timingBasisKey, sampledAtMs: Date.now() });
  if (timingSampleRef.current.key !== timingBasisKey) {
    timingSampleRef.current = { key: timingBasisKey, sampledAtMs: Date.now() };
  }
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hasLiveTimingAnchor =
    typeof tab.subagentData?.startedAtMs === "number" ||
    typeof tab.subagentData?.elapsedMs === "number" ||
    Boolean(
      threadSlice?.turns?.some(rawTurn =>
        Boolean(rawTurn && typeof rawTurn === "object" && normalizeTimestampMs((rawTurn as Record<string, unknown>).startedAtMs) !== null),
      ),
    );
  const shouldTickDuration = Boolean(visible && isLiveTiming && transportConnected && hasLiveTimingAnchor);
  useEffect(() => {
    if (!shouldTickDuration) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [shouldTickDuration]);
  const elapsedMs = useMemo(
    () =>
      resolveSubagentDetailElapsedMs({
        subagentData: tab.subagentData,
        turns: threadSlice?.turns,
        live: isLiveTiming,
        nowMs,
        sampledAtMs: timingSampleRef.current.sampledAtMs,
      }),
    [isLiveTiming, nowMs, tab.subagentData, threadSlice?.turns],
  );
  const subagentDurationLabel = elapsedMs === null ? null : formatDurationCompact(elapsedMs);

  return (
    <ConversationPane
      pane={pane}
      contentVisible={context.contentVisible !== false}
      items={items}
      windowMode={threadSlice?.windowMode ?? "live_tail"}
      onReturnToLatest={() => void subagentController.returnToLiveTail(threadId)}
      hasOlderItems={threadSlice?.hasOlder === true}
      onAtTopLoadOlder={() => (threadId ? subagentController.loadOlderHistory(threadId).then(() => undefined) : undefined)}
      onLoadOlderTurnItems={(turnId, cursor) => (threadId ? subagentController.loadOlderTurnItems(threadId, turnId, cursor).then(() => undefined) : undefined)}
      confirmedRunning={isRunning}
      isStreaming={isRunning}
      historyLoading={loading && items.length === 0}
      historyError={items.length === 0 ? errorMessage : null}
      historyErrorCode={items.length === 0 ? errorCode : null}
      onRetryHistory={() => void loadSubagentThread(true)}
      missingThreadError={items.length === 0 && missingState.missing ? missingState.reason : null}
      missingThreadChecking={missingState.checking}
      onRecheckMissingThread={() => void handleRecheckMissing()}
      instanceDisplayName={instanceDisplayName}
      models={models}
      selectedModelId={selectedModelId}
      reasoningEffort={reasoningEffort}
      subagentDurationLabel={subagentDurationLabel}
      showUserMessageNavRail={false}
      onQuoteMessage={onQuoteMessage}
      inMobileFullScreen={inMobileFullScreen}
      collectedQuoteCount={collectedQuoteCount}
      onReturnToConversationFromMobileScreen={onReturnToConversationFromMobileScreen}
      onCopySelection={copyCommands?.copySelection}
      onCopyMessageText={copyCommands?.copyMessage}
      onCopyCode={copyCommands?.copyCode}
      onOpenFileLink={onOpenFile ? (path, line, opts) => onOpenFile(path, line, opts?.projectId ?? undefined) : undefined}
      // P0-4 安全边界：远程网页/PWA 不传递宿主机默认浏览器回调，仅本机桌面端与 Android 容器保留该入口。
      onOpenBrowser={isDesktopClient || isAndroidContainer ? path => subagentFileMenu.openBrowser(path) : undefined}
      getFileMenuOptions={subagentFileMenu.getFileMenuOptions}
      prefetchFileContextMenu={subagentFileMenu.prefetchFileContextMenu}
      verifyImplicitFileRefs={verifyImplicitFileRefs}
      resolveImplicitFileRef={subagentFileMenu.peekPathExists}
      probeImplicitFileRefs={subagentFileMenu.probePaths}
      implicitFileRefOwnerKey={subagentScopeKey ? `${props.authEpoch ?? 0}:${subagentScopeKey}:${subagentCwd}` : undefined}
      implicitFileRefCacheKey={subagentFileMenu.pathsOwnerKey}
      isDesktopClient={isDesktopClient}
      isAndroidContainer={isAndroidContainer}
      className="min-h-0 min-w-0 flex-1"
    />
  );
}
