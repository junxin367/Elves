import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { statusTypeOf } from "../../../../../assets/harness/session-status.js";
import { SESSION_STORE_SYNCING_ERROR_CODE, isSessionStoreSyncingError } from "../../protocol/core/store";
import { isMissingThreadError } from "../../protocol/session/related";
import { isThreadSliceActive, workspaceStores } from "../../stores";
import { useThreadLiveStore } from "../../stores/threadLiveStore";
import { type MissingThreadState, executeMissingThreadRecheck } from "../conversation/ConversationPaneHelpers";
import {
  type ComposerModelCapability,
  type ConversationBackend,
  ConversationPane,
  type ConversationPaneProps,
  createConversationPaneIdentity,
} from "../conversation/index";
import { useLocalFileContextMenu } from "../localFileMenuController";
import { createConversationController } from "../runtime/conversationController";
import type { ReaderController } from "../runtime/readerController";
import type { RuntimeTransport } from "../runtime/runtimeTransport";
import { inferConversationBackend, projectTurnsToTranscript, readNonEmptyString } from "../workspaceViewProjectors";
import type { ReaderSessionSlotContext } from "./ReaderExtensionViews";
import { formatDurationCompact } from "./readerModels";
import type { ReaderSubagentData } from "./readerTypes";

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
  readonly onCopyText?: (value: string) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  /** 按 6072e9be6 恢复（LP-0191）：旧位置 scripts/quote-references.test.mjs:2441；只读子智能体跨面板划词引用至主会话编辑区。 */
  readonly onQuoteMessage?: ConversationPaneProps["onQuoteMessage"];
  readonly inMobileFullScreen?: boolean;
  readonly collectedQuoteCount?: number;
  readonly onReturnToConversationFromMobileScreen?: () => void;
}

const INITIAL_SUBAGENT_MISSING: MissingThreadState = { missing: false, checking: false, reason: "" };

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

/**
 * 右侧多标签面板与手机整页共用的只读子智能体详情视图（同文档 ConversationPane 内核）：
 * - 独立通过 conversation.reloadThread(threadId) 拉取子智能体历史并订阅共享 liveStore，不切换主会话选中态或改写主草稿；
 * - 强制以 paneKind="subagent" + readOnly=true 实例化 ConversationPane，自动展示 36px SubagentMetaHeader 与只读正文，隐藏输入框、编辑与 Fork；
 * - 兼容 PC 右侧标签页与手机独立整页，点击文件引用交由所属子智能体上下文打开。
 */
export function SubagentSessionView(props: SubagentSessionViewProps) {
  const {
    context,
    transport,
    fallbackBackend,
    fallbackInstanceId,
    fallbackInstanceLabel,
    fallbackModelId,
    fallbackReasoningEffort,
    models,
    isDesktopClient = false,
    isAndroidContainer = false,
    transportConnected = true,
    onCopyText,
    onQuoteMessage,
    inMobileFullScreen,
    collectedQuoteCount,
    onReturnToConversationFromMobileScreen,
  } = props;
  const { threadId, visible, tab, onOpenFile } = context;
  // 必须通过 use* 标识符直接调用 useThreadLiveStore，禁止改回 workspaceStores.threadLive(...) 成员表达式，防止 React Compiler 误缓存引发 React #310 白屏。
  const threadSlice = useThreadLiveStore(state => (threadId ? state.byThreadId[threadId] : undefined));
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [missingState, setMissingState] = useState<MissingThreadState>(INITIAL_SUBAGENT_MISSING);
  const loadedThreadRef = useRef<string>("");
  const transportConnectedRef = useRef(transportConnected);
  transportConnectedRef.current = transportConnected;

  useEffect(() => {
    setMissingState(INITIAL_SUBAGENT_MISSING);
    setErrorMessage(null);
    setErrorCode(null);
  }, [threadId]);

  const rawThread = threadSlice?.thread as Record<string, unknown> | undefined;
  const backend = useMemo<ConversationBackend>(() => {
    const rawKind = readNonEmptyString(rawThread?.backend) ?? readNonEmptyString(rawThread?.sessionType);
    return rawKind ? inferConversationBackend(rawKind) : fallbackBackend;
  }, [fallbackBackend, rawThread?.backend, rawThread?.sessionType]);
  const instanceId = readNonEmptyString(rawThread?.instanceId) ?? fallbackInstanceId;

  // 为当前只读子智能体标签实例化独立 paneKind="subagent" 的 ConversationController：
  // 独立维护 bindingEpoch / activeReads，绝不与主会话抢占读槽位、不触发主会话 stale 丢弃，也不改动主会话选中态。
  const subagentController = useMemo(
    () =>
      createConversationController({
        transport: {
          requestJson: (path, body, opts) =>
            transport.request(path, {
              method: body === undefined ? "GET" : "POST",
              body,
              signal: opts?.signal,
              idempotencyKey: opts?.idempotencyKey,
            }),
          isReadOnly: () => true,
        },
        paneKind: "subagent",
        paneId: `subagent-pane-${threadId || tab.id}`,
        initialThreadId: threadId || null,
        backend,
        instanceId,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- backend/instanceId 变更经 syncPaneBackend 原地同步
    [tab.id, threadId, transport],
  );

  useEffect(() => {
    subagentController.syncPaneBackend(backend, instanceId);
  }, [backend, instanceId, subagentController]);

  useEffect(() => {
    return () => {
      subagentController.dispose();
    };
  }, [subagentController]);

  const loadSubagentThread = useCallback(
    async (force = false) => {
      if (!threadId) return;
      if (!force && loadedThreadRef.current === threadId && threadSlice?.turns && threadSlice.turns.length > 0) return;
      setLoading(true);
      setErrorMessage(null);
      setErrorCode(null);
      try {
        await subagentController.reloadThread(threadId);
        loadedThreadRef.current = threadId;
        setMissingState(INITIAL_SUBAGENT_MISSING);
      } catch (err) {
        if (isMissingThreadError(err, threadId)) {
          setMissingState({
            missing: true,
            checking: false,
            reason: err instanceof Error ? err.message : "",
          });
        } else {
          setErrorMessage(err instanceof Error ? err.message : "读取子智能体会话失败");
          setErrorCode(isSessionStoreSyncingError(err) ? SESSION_STORE_SYNCING_ERROR_CODE : null);
        }
      } finally {
        setLoading(false);
      }
    },
    [subagentController, threadId, threadSlice?.turns],
  );

  const handleRecheckMissing = useCallback(async () => {
    if (!threadId) return;
    await executeMissingThreadRecheck({
      checking: missingState.checking,
      paneOnline: transportConnectedRef.current,
      currentReason: missingState.reason,
      reloadThread: async () => {
        await subagentController.reloadThread(threadId);
        loadedThreadRef.current = threadId;
      },
      onStateChange: setMissingState,
    });
  }, [missingState.checking, missingState.reason, subagentController, threadId]);

  useEffect(() => {
    if (!visible || !threadId) return;
    if (loadedThreadRef.current === threadId) return;
    void loadSubagentThread(false);
  }, [loadSubagentThread, threadId, visible]);

  // 按 6072e9be6 恢复（LP-0167）：旧位置 assets/harness/features/session/related.js:440-470；
  // 可见只读子智能体页每 2000ms 只读补读，离开页面、切回主会话、断线或 document.hidden=true 时立即停表。
  const pollControllerRef = useRef<ReturnType<typeof createSubagentReadPollController> | null>(null);
  useEffect(() => {
    const controller = createSubagentReadPollController({
      intervalMs: SUBAGENT_POLL_INTERVAL_MS,
      readThread: async id => {
        await subagentController.reloadThread(id);
        loadedThreadRef.current = id;
      },
      onReadError: (err, id) => {
        if (isMissingThreadError(err, id)) {
          setMissingState({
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
  }, [subagentController]);

  useEffect(() => {
    pollControllerRef.current?.sync({
      threadId: threadId || "",
      visible,
      connected: transportConnected,
    });
  }, [threadId, transportConnected, visible]);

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
    onCopyText: text => onCopyText?.(text),
    onShowNotice: (msg, isError) => props.onNotice?.(msg, isError),
  });
  const subagentScopeKey = threadId ? `${context.scopeKey}:subagent:${threadId}` : null;
  const verifyImplicitFileRefs = Boolean(workspacePathsExistSupported && subagentFileMenu.canVerifyPaths() && threadId && subagentScopeKey);
  const items = useMemo(
    () => projectTurnsToTranscript(threadSlice?.turns, { backend, sessionPlan: threadSlice?.sessionPlan, cwd: threadCwd }),
    [backend, threadCwd, threadSlice?.sessionPlan, threadSlice?.turns],
  );
  const rawThreadStatus = statusTypeOf(rawThread?.status);
  const isTerminalThread = ["completed", "failed", "interrupted", "cancelled", "canceled", "stopped", "idle"].includes(rawThreadStatus);
  const isRunning = isThreadSliceActive(threadSlice) || (!isTerminalThread && tab.subagentData?.status === "active");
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
      onCopyMessageText={text => onCopyText?.(text)}
      onCopyCode={code => onCopyText?.(code)}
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
