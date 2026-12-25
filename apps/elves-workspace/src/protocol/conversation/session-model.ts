// 会话单源状态模型与正交生命周期内核（SessionModel 基础层，零 DOM 依赖）：
// 1. 以正交三维度（availability / threadFetch+historyFetch / freshness）替代离散布尔标志位，
//    派生状态（missingChecking / isEnded / isReadOnly / placeholder / composerMode）由纯 Selector 唯一计算；
// 2. 统一持久侧边（ephemeral === false）与临时侧边（ephemeral !== false）在 remote/sideIdleReleased 及 410 下的语义分流，
//    供 live-ingest.js、session-reader.js 与主会话/侧边/子智能体面板共用同一份权威规则，reducer 返回的 effects 由 session-reader.js 统一执行；
// 3. 提供按 (scope, threadId) 维度的资源租约计数（接入 live-store.js LRU 保护与零租约即时回收）及最近 20 条状态迁移诊断轨迹。

import { recordDiagnostic } from "../../../../../assets/harness/diagnostics.js";

/** @typedef {"unknown" | "active" | "missing" | "expired" | "idle_released" | "closed"} SessionAvailability */
/** @typedef {"idle" | "loading" | "failed"} SessionFetchStatus */
/** @typedef {"unknown" | "fresh" | "stale"} SessionFreshness */
/** @typedef {"main" | "side" | "subagent"} SessionPaneMode */
/** @typedef {"none" | "skeleton" | "missing_error" | "history_error" | "empty"} SessionBodyPlaceholder */
/** @typedef {"closed" | "idle_released_banner" | "expired_banner" | "ownership_banner" | "form"} SessionComposerMode */

/**
 * @typedef {Object} SessionLifecycleTraceEntry
 * @property {string} type
 * @property {SessionAvailability} from
 * @property {SessionAvailability} to
 * @property {SessionFetchStatus} fetch
 * @property {string} detail
 */

/**
 * @typedef {Object} SessionLifecycleState
 * @property {SessionAvailability} availability
 * @property {boolean | null} ephemeral
 * @property {string} missingReason
 * @property {{ status: SessionFetchStatus, requestId: number, error: string }} threadFetch
 * @property {{ status: SessionFetchStatus, initialized: boolean, error: string, errorCode?: string }} historyFetch
 * @property {SessionFreshness} freshness
 * @property {SessionLifecycleTraceEntry[]} trace
 */

/**
 * @typedef {Object} SessionLifecycleAction
 * @property {string} [type]
 * @property {boolean | null} [ephemeral]
 * @property {string | null} [threadId]
 * @property {ThreadRecord | null} [thread]
 * @property {boolean} [hasTurns]
 * @property {string} [syncState]
 * @property {number} [requestId]
 * @property {boolean} [historySettled]
 * @property {string} [message]
 * @property {string} [errorCode]
 * @property {boolean} [latestPage]
 * @property {SessionPaneMode | string} [mode]
 * @property {boolean | null} [threadEphemeral]
 * @property {boolean | null} [paramEphemeral]
 * @property {string} [reason]
 */

/**
 * @typedef {Object} SessionLifecycleResult
 * @property {SessionLifecycleState} state
 * @property {string[]} effects
 */

/**
 * @typedef {string | { type?: string, activeFlags?: string[], status?: string | { type?: string, activeFlags?: string[] } }} ThreadStatusLike
 */

/**
 * @typedef {Object} ThreadNativeCapabilities
 * @property {boolean} [goal]
 * @property {boolean} [compact]
 * @property {boolean} [fork]
 * @property {boolean} [forkHistory]
 * @property {boolean} [side]
 */

/**
 * @typedef {Object} ThreadCapabilities
 * @property {boolean} [goalComposer]
 * @property {boolean} [compact]
 * @property {boolean} [forkThread]
 * @property {boolean} [forkHistory]
 * @property {boolean} [sideThreads]
 * @property {boolean} [messageEditHistory]
 */

/**
 * @typedef {Object} QueueRemoteImage
 * @property {string} [source]
 * @property {string} [url]
 */

/**
 * @typedef {Object} QueueMessageRecord
 * @property {string} [id]
 * @property {string | null} [clientUserMessageId]
 * @property {string | null} [serverQueuedMessageId]
 * @property {boolean} [paused]
 * @property {boolean} [manualPaused]
 * @property {string | null} [remoteDeliveryState]
 * @property {{ status?: string | null } | null} [submission]
 * @property {{ clientUserMessageId?: string | null } | null} [submissionOptions]
 * @property {QueueRemoteImage[]} [remoteImages]
 * @property {{ fileAttachments?: unknown[] } | null} [context]
 */

/**
 * @typedef {Object} QueueEditRecord
 * @property {string} [editId]
 * @property {string | null} [state]
 * @property {string | null} [editState]
 * @property {QueueMessageRecord | null} [message]
 */

/**
 * 核心会话记录契约（主会话、侧边会话与子智能体面板共用）。
 *
 * @typedef {Object} ThreadRecord
 * @property {string} [id]
 * @property {string | null} [nativeId]
 * @property {string} [title]
 * @property {string} [viewKind]
 * @property {boolean} [serviceSide]
 * @property {boolean | null} [ephemeral]
 * @property {ThreadStatusLike | null} [status]
 * @property {boolean} [sideThreadClosed]
 * @property {boolean} [sideIdleReleased]
 * @property {boolean} [sideThreadExpired]
 * @property {boolean | null} [externalWriter]
 * @property {unknown[]} [externalHolders]
 * @property {boolean | null} [hasUnreadTurn]
 * @property {{ firstUnread?: unknown } | null} [readState]
 * @property {unknown[]} [requests]
 * @property {unknown} [priority]
 * @property {unknown} [lastTurnOutcome]
 * @property {unknown[]} [backgroundTaskItems]
 * @property {string | unknown[]} [backgroundTasks]
 * @property {QueueMessageRecord[]} [queuedMessages]
 * @property {QueueEditRecord[]} [queuedEdits]
 * @property {number | null} [queueRevision]
 * @property {unknown} [goal]
 * @property {unknown} [tokenUsage]
 * @property {boolean} [fastMode]
 * @property {string} [permissionMode]
 * @property {number | null} [permissionRevision]
 * @property {string} [model]
 * @property {string} [reasoningEffort]
 * @property {ThreadNativeCapabilities & { [key: string]: boolean | undefined }} [nativeCapabilities]
 * @property {ThreadCapabilities & { [key: string]: boolean | undefined }} [capabilities]
 * @property {unknown} [scheduledMessageSummary]
 * @property {number | null} [scheduledMessageRevision]
 * @property {string | null} [passiveActiveTurnId]
 * @property {number | null} [passiveStartedAtMs]
 * @property {boolean} [messageEditReady]
 * @property {unknown} [editableMessage]
 * @property {unknown} [sessionMetrics]
 */

/**
 * @typedef {Object} MissingThreadErrorLike
 * @property {number | string} [code]
 * @property {string} [message]
 * @property {string} [errorCode]
 * @property {string} [reason]
 * @property {string} [readThreadId]
 * @property {string} [readThreadScope]
 */

/**
 * @typedef {Object} ThreadMetaEventParams
 * @property {string} [title]
 * @property {string} [threadName]
 * @property {string} [name]
 * @property {ThreadStatusLike} [status]
 * @property {string | null} [passiveActiveTurnId]
 * @property {number | null} [passiveStartedAtMs]
 * @property {{ firstUnread?: unknown } | null} [readState]
 * @property {boolean} [fastMode]
 * @property {string} [permissionMode]
 * @property {number | null} [permissionRevision]
 * @property {string} [model]
 * @property {string} [reasoningEffort]
 * @property {ThreadNativeCapabilities} [nativeCapabilities]
 * @property {unknown} [goal]
 * @property {unknown} [tokenUsage]
 * @property {number} [revision]
 * @property {unknown} [summary]
 */

/** @typedef {{ queueEpoch: string, queueRevision: number }} VersionedQueueSnapshot */
/** @typedef {"ignore" | "needsReload" | "apply"} QueueSnapshotDecision */
/**
 * @typedef {Object} QueueSnapshotEvaluationOptions
 * @property {VersionedQueueSnapshot | null} [currentVersion]
 * @property {{ has?: (epoch: string) => boolean } | null} [retiredEpochs]
 * @property {{ queueEpoch?: unknown, queueRevision?: unknown } | null} [snapshot]
 * @property {boolean} [authoritative]
 * @property {number | null} [readVersion]
 * @property {number | null} [currentQueueVersion]
 */
/**
 * @typedef {Object} QueueSnapshotEvaluationResult
 * @property {QueueSnapshotDecision} decision
 * @property {VersionedQueueSnapshot | null} nextVersion
 * @property {string | null} retireEpoch
 */

/**
 * @typedef {Object} ReconcileThreadReadOptions
 * @property {boolean} [usageChanged]
 * @property {unknown} [notifiedTokenUsage]
 * @property {boolean} [runtimeChanged]
 * @property {ThreadStatusLike | null} [notifiedStatus]
 * @property {string | null | undefined} [notifiedPassiveTurnId]
 * @property {number | null} [notifiedPassiveStartedAtMs]
 * @property {boolean} [goalChanged]
 * @property {unknown} [notifiedGoal]
 * @property {boolean} [queueChanged]
 * @property {QueueMessageRecord[] | null} [notifiedQueue]
 * @property {QueueEditRecord[] | null} [notifiedQueueEdits]
 * @property {number | null} [notifiedQueueRevision]
 * @property {boolean} [fastChanged]
 * @property {boolean | undefined} [notifiedFastMode]
 * @property {boolean} [readMarkChanged]
 */

/**
 * @typedef {Object} SessionSubscriberError
 * @property {number} atMs
 * @property {string} threadId
 * @property {string} ownerId
 * @property {string} sourceOwnerId
 * @property {string} reason
 * @property {string} errorType
 * @property {string} message
 */

/**
 * @typedef {Object} SessionStoreUpdateEvent
 * @property {string} scope
 * @property {string} threadId
 * @property {string | null} sourceOwnerId
 * @property {string} reason
 */

/** @typedef {(event: SessionStoreUpdateEvent) => void} SessionStoreListener */

const MAX_TRACE_ENTRIES = 20;
const MAX_SUBSCRIBER_ERRORS = 50;
/** @type {SessionSubscriberError[]} */
const subscriberErrors: any = [];

/**
 * @returns {SessionSubscriberError[]}
 */
export function getSessionSubscriberErrors(): any {
  return [...subscriberErrors];
}

/**
 * @returns {void}
 */
export function clearSessionSubscriberErrors(): any {
  subscriberErrors.length = 0;
}

/**
 * @param {{ ephemeral?: boolean | null }} [options]
 * @returns {SessionLifecycleState}
 */
export function createSessionLifecycleState({ ephemeral = null }: any = {}): any {
  return {
    availability: "unknown", // "unknown" | "active" | "missing" | "expired" | "idle_released" | "closed"
    ephemeral: typeof ephemeral === "boolean" ? ephemeral : null,
    missingReason: "",
    threadFetch: { status: "idle", requestId: 0, error: "" }, // "idle" | "loading" | "failed"
    historyFetch: { status: "idle", initialized: false, error: "", errorCode: "" },
    freshness: "unknown", // "unknown" | "fresh" | "stale"
    trace: [],
  };
}

/**
 * @param {boolean | null | undefined} currentEphemeral
 * @param {boolean | null | undefined} threadEphemeral
 * @param {boolean | null | undefined} paramEphemeral
 * @returns {boolean}
 */
export function isEphemeralSideSession(currentEphemeral?: any, threadEphemeral?: any, paramEphemeral?: any): any {
  if (paramEphemeral === false || threadEphemeral === false || currentEphemeral === false) return false;
  return true;
}

/**
 * @param {ThreadRecord | null | undefined} thread
 * @returns {SessionAvailability}
 */
export function resolveAvailabilityFromThread(thread?: any): any {
  if (!thread || typeof thread !== "object") return "unknown";
  if (thread.sideThreadClosed === true) return "closed";
  if (thread.ephemeral !== false && thread.sideIdleReleased === true) return "idle_released";
  if (thread.ephemeral !== false && thread.sideThreadExpired === true) return "expired";
  return "active";
}

/**
 * @param {SessionLifecycleState} current
 * @param {string} type
 * @param {SessionAvailability} nextAvailability
 * @param {string} [detail]
 * @returns {SessionLifecycleTraceEntry[]}
 */
function appendTrace(current?: any, type?: any, nextAvailability?: any, detail: any = ""): any {
  /** @type {SessionLifecycleTraceEntry} */
  const entry: any = {
    type,
    from: current.availability,
    to: nextAvailability,
    fetch: current.threadFetch?.status || "idle",
    detail: detail ? String(detail).slice(0, 120) : "",
  };
  const prev: any = Array.isArray(current.trace) ? current.trace : [];
  return prev.length >= MAX_TRACE_ENTRIES ? [...prev.slice(-(MAX_TRACE_ENTRIES - 1)), entry] : [...prev, entry];
}

/**
 * @param {SessionLifecycleState | null | undefined} lc
 * @returns {boolean}
 */
export function isSessionMissing(lc?: any): any {
  return lc?.availability === "missing";
}

/**
 * @param {SessionLifecycleState | null | undefined} lc
 * @returns {boolean}
 */
export function isSessionMissingChecking(lc?: any): any {
  return lc?.availability === "missing" && lc?.threadFetch?.status === "loading";
}

/**
 * @param {SessionLifecycleState | null | undefined} lc
 * @returns {boolean}
 */
export function isSessionExpired(lc?: any): any {
  return lc?.availability === "expired" || lc?.availability === "idle_released";
}

/**
 * @param {SessionLifecycleState | null | undefined} lc
 * @returns {boolean}
 */
export function isSessionClosed(lc?: any): any {
  return lc?.availability === "closed";
}

/**
 * @param {SessionLifecycleState | null | undefined} lc
 * @returns {boolean}
 */
export function isSessionHardEnded(lc?: any): any {
  return lc?.availability === "expired" || lc?.availability === "idle_released" || lc?.availability === "closed";
}

/**
 * @param {SessionLifecycleState | null | undefined} lc
 * @returns {boolean}
 */
export function isSessionEnded(lc?: any): any {
  return isSessionHardEnded(lc) || lc?.availability === "missing";
}

/**
 * @param {SessionLifecycleState | null | undefined} lc
 * @returns {boolean}
 */
export function canSessionAcceptEvents(lc?: any): any {
  return lc?.availability === "unknown" || lc?.availability === "active";
}

/**
 * @param {SessionLifecycleState | null | undefined} lc
 * @returns {boolean}
 */
export function canSessionReadHistory(lc?: any): any {
  // 执行过期/闲置退订仅禁止继续发送和事件写入，仍保留只读历史与翻页读取能力；仅 missing 与 closed 禁止历史读取。
  return lc?.availability === "unknown" || lc?.availability === "active" || lc?.availability === "expired" || lc?.availability === "idle_released";
}

/**
 * @param {SessionLifecycleState | null | undefined} lc
 * @param {SessionPaneMode} [mode]
 * @returns {boolean}
 */
export function isSessionReadOnlyByLifecycle(lc?: any, mode: any = "side"): any {
  if (mode === "subagent") return true;
  return isSessionEnded(lc);
}

/**
 * @param {SessionLifecycleState | null | undefined} lc
 * @param {boolean} [hasTurns]
 * @returns {SessionBodyPlaceholder}
 */
export function resolveSessionBodyPlaceholder(lc?: any, hasTurns: any = false): any {
  if (hasTurns) return "none";
  if (isSessionMissing(lc)) {
    return isSessionMissingChecking(lc) ? "skeleton" : "missing_error";
  }
  if (lc?.historyFetch?.error) return "history_error";
  if (!lc?.historyFetch?.initialized) return "skeleton";
  return "empty";
}

/**
 * @param {SessionLifecycleState | null | undefined} lc
 * @param {ThreadRecord | null | undefined} thread
 * @returns {SessionComposerMode}
 */
export function resolveSessionComposerMode(lc?: any, thread?: any): any {
  if (lc?.availability === "closed" || thread?.sideThreadClosed === true || thread?.viewKind === "subagent") return "closed";
  if (lc?.availability === "idle_released") return "idle_released_banner";
  if (lc?.availability === "expired") return "expired_banner";
  if (isSessionMissing(lc)) return "form";
  if (thread?.ephemeral !== false && thread?.sideIdleReleased === true) return "idle_released_banner";
  if (thread?.ephemeral !== false && thread?.sideThreadExpired === true) return "expired_banner";
  if (thread?.externalWriter === true) return "ownership_banner";
  return "form";
}

// 单源 remote/sideIdleReleased 归并规则：live-ingest.js 与 conversation-pane.js 必须共同调用此函数，
// 防止持久侧边（ephemeral === false）被误标为临时侧边过期而永久锁死输入框（根治 R19 P1）。
/**
 * @param {ThreadRecord | null | undefined} thread
 * @param {{ ephemeral?: boolean | null }} [params]
 * @param {boolean | null} [currentEphemeral]
 * @returns {{ ephemeral: boolean, expired: boolean, nextThread: ThreadRecord | null | undefined }}
 */
export function applySideIdleReleasedToThread(thread?: any, params: any = {}, currentEphemeral: any = null): any {
  const ephemeral: any = isEphemeralSideSession(currentEphemeral, thread?.ephemeral, params?.ephemeral);
  if (!ephemeral) {
    return {
      ephemeral: false,
      expired: false,
      nextThread: thread ? { ...thread, ephemeral: false, status: { type: "notLoaded" } } : thread,
    };
  }
  return {
    ephemeral: true,
    expired: true,
    nextThread: thread
      ? {
          ...thread,
          ephemeral: true,
          sideIdleReleased: true,
          sideThreadExpired: true,
          status: { type: "idle" },
          hasUnreadTurn: false,
          requests: [],
          priority: null,
          passiveActiveTurnId: null,
          passiveStartedAtMs: null,
        }
      : thread,
  };
}

/**
 * @param {SessionLifecycleState | null | undefined} current
 * @param {SessionLifecycleAction | null | undefined} action
 * @returns {SessionLifecycleResult}
 */
export function reduceSessionLifecycle(current?: any, action?: any): any {
  const prev: any = current || createSessionLifecycleState();
  const type: any = action?.type || "";

  if (type === "REBIND") {
    const next: any = createSessionLifecycleState({ ephemeral: action?.ephemeral ?? null });
    next.trace = appendTrace(prev, type, next.availability, action?.threadId ? `bind:${action.threadId}` : "unbind");
    return { state: next, effects: [] };
  }

  if (type === "HYDRATE_LIVE") {
    const thread: any = action?.thread || null;
    const nextAvailability: any = thread ? resolveAvailabilityFromThread(thread) : "active";
    const ephemeral: any = typeof thread?.ephemeral === "boolean" ? thread.ephemeral : prev.ephemeral;
    return {
      state: {
        ...prev,
        availability: nextAvailability,
        ephemeral,
        missingReason: "",
        historyFetch: {
          status: "idle",
          initialized: true,
          error: action?.hasTurns === false ? "此侧边会话的历史暂时不可读取，请刷新重试。" : "",
          errorCode: "",
        },
        freshness: action?.syncState === "live" ? "fresh" : "stale",
        trace: appendTrace(prev, type, nextAvailability),
      },
      effects: [],
    };
  }

  if (type === "THREAD_FETCH_START") {
    const requestId: any = typeof action?.requestId === "number" && Number.isInteger(action.requestId) ? action.requestId : prev.threadFetch.requestId + 1;
    return {
      state: {
        ...prev,
        threadFetch: { status: "loading", requestId, error: "" },
        historyFetch: prev.availability === "missing" ? { ...prev.historyFetch, error: "" } : prev.historyFetch,
        trace: appendTrace(prev, type, prev.availability, `req=${requestId}`),
      },
      effects: [],
    };
  }

  if (type === "THREAD_LOADED") {
    const thread: any = action?.thread;
    const nextAvailability: any = resolveAvailabilityFromThread(thread);
    const ephemeral: any = typeof thread?.ephemeral === "boolean" ? thread.ephemeral : prev.ephemeral;
    const wasMissing = prev.availability === "missing";
    /** @type {string[]} */
    const effects: any = [];
    if (nextAvailability === "closed" || nextAvailability === "expired" || nextAvailability === "idle_released") {
      effects.push("stopPolling", "releasePresence", "syncTabState");
    } else if (wasMissing && nextAvailability === "active") {
      effects.push("fetchHistory", "schedulePoll", "syncPresence", "updateComposer", "syncTabState");
    }
    return {
      state: {
        ...prev,
        availability: nextAvailability,
        ephemeral,
        missingReason: "",
        threadFetch: { status: "idle", requestId: action?.requestId ?? prev.threadFetch.requestId, error: "" },
        historyFetch:
          nextAvailability === "closed" && action?.historySettled === true ? { ...prev.historyFetch, status: "idle", initialized: true } : prev.historyFetch,
        trace: appendTrace(prev, type, nextAvailability),
      },
      effects,
    };
  }

  if (type === "THREAD_FETCH_FAILED") {
    const message: any = typeof action?.message === "string" ? action.message : "";
    return {
      state: {
        ...prev,
        missingReason: prev.availability === "missing" && message ? message : prev.missingReason,
        threadFetch: { status: "failed", requestId: action?.requestId ?? prev.threadFetch.requestId, error: message },
        historyFetch: prev.availability === "missing" ? { ...prev.historyFetch, error: "" } : prev.historyFetch,
        trace: appendTrace(prev, type, prev.availability, message),
      },
      effects: prev.availability === "missing" ? ["updateComposer", "renderMessages", "syncTabState"] : [],
    };
  }

  if (type === "THREAD_FETCH_SETTLED") {
    if (prev.threadFetch.status !== "loading") return { state: prev, effects: [] };
    return {
      state: {
        ...prev,
        threadFetch: { ...prev.threadFetch, status: "idle" },
        trace: appendTrace(prev, type, prev.availability),
      },
      effects: [],
    };
  }

  if (type === "HISTORY_LOADED") {
    if (!canSessionReadHistory(prev)) return { state: prev, effects: [] };
    const ephemeral: any = typeof action?.ephemeral === "boolean" ? action.ephemeral : prev.ephemeral;
    const nextAvailability: any = prev.availability === "unknown" ? "active" : prev.availability;
    return {
      state: {
        ...prev,
        availability: nextAvailability,
        ephemeral,
        historyFetch: {
          status: "idle",
          initialized: true,
          error: action?.hasTurns === false ? "此侧边会话的历史暂时不可读取，请刷新重试。" : "",
          errorCode: "",
        },
        freshness: action?.latestPage ? "fresh" : prev.freshness,
        trace: appendTrace(prev, type, nextAvailability),
      },
      effects: [],
    };
  }

  if (type === "HISTORY_FAILED") {
    if (!canSessionReadHistory(prev)) return { state: prev, effects: [] };
    const message: any = typeof action?.message === "string" ? action.message : "读取会话历史失败";
    const errorCode: any = typeof action?.errorCode === "string" ? action.errorCode : "";
    return {
      state: {
        ...prev,
        historyFetch: { status: "failed", initialized: prev.historyFetch.initialized, error: message, errorCode },
        trace: appendTrace(prev, type, prev.availability, message),
      },
      effects: [],
    };
  }

  if (type === "HISTORY_LOADING_START") {
    if (!canSessionReadHistory(prev)) return { state: prev, effects: [] };
    return {
      state: {
        ...prev,
        historyFetch: {
          status: "loading",
          initialized: prev.historyFetch.initialized,
          error: action?.latestPage ? "" : prev.historyFetch.error,
          errorCode: action?.latestPage ? "" : prev.historyFetch.errorCode || "",
        },
      },
      effects: [],
    };
  }

  if (type === "THREAD_MISSING") {
    if (prev.availability === "closed") return { state: prev, effects: [] };
    const message: any = typeof action?.message === "string" ? action.message : "";
    return {
      state: {
        ...prev,
        availability: "missing",
        missingReason: message,
        threadFetch: { status: "idle", requestId: prev.threadFetch.requestId, error: "" },
        historyFetch: { status: "idle", initialized: false, error: "", errorCode: "" },
        freshness: "unknown",
        trace: appendTrace(prev, type, "missing", message),
      },
      effects: [
        "abortHistory",
        "stopPolling",
        "clearTranscript",
        "removeLiveStore",
        "stripLiveFields",
        "releasePresence",
        "updateComposer",
        "renderMessages",
        "syncTabState",
      ],
    };
  }

  if (type === "SIDE_EXPIRED") {
    if (prev.availability === "closed") return { state: prev, effects: [] };
    const ephemeral: any = isEphemeralSideSession(prev.ephemeral, action?.threadEphemeral, action?.paramEphemeral);
    if (action?.mode !== "side" || !ephemeral) {
      return reduceSessionLifecycle(prev, { type: "THREAD_MISSING", message: action?.message || "" });
    }
    return {
      state: {
        ...prev,
        availability: "expired",
        ephemeral: true,
        missingReason: "",
        threadFetch: { status: "idle", requestId: prev.threadFetch.requestId, error: "" },
        historyFetch: {
          status: "idle",
          initialized: true,
          error: action?.hasTurns === false ? "此侧边会话的历史暂时不可读取，请刷新重试。" : "",
          errorCode: "",
        },
        freshness: "fresh",
        trace: appendTrace(prev, type, "expired"),
      },
      effects: ["abortHistory", "stopPolling", "markThreadExpired", "syncLiveStore", "releasePresence", "updateComposer", "renderMessages", "syncTabState"],
    };
  }

  if (type === "SIDE_IDLE_RELEASED") {
    if (prev.availability === "closed") return { state: prev, effects: [] };
    const ephemeral: any = isEphemeralSideSession(prev.ephemeral, action?.threadEphemeral, action?.paramEphemeral);
    if (!ephemeral) {
      const nextAvailability: any = prev.availability === "unknown" ? "active" : prev.availability;
      return {
        state: {
          ...prev,
          availability: nextAvailability,
          ephemeral: false,
          freshness: "stale",
          trace: appendTrace(prev, type, nextAvailability, "persistent:notLoaded"),
        },
        effects: ["markThreadNotLoaded", "syncLiveStore", "syncTabState", "scheduleReloadIfVisible"],
      };
    }
    return {
      state: {
        ...prev,
        availability: "idle_released",
        ephemeral: true,
        missingReason: "",
        threadFetch: { status: "idle", requestId: prev.threadFetch.requestId, error: "" },
        historyFetch: {
          status: "idle",
          initialized: prev.historyFetch.initialized || true,
          error: action?.hasTurns === false ? "此侧边会话的历史暂时不可读取，请刷新重试。" : "",
          errorCode: "",
        },
        freshness: "fresh",
        trace: appendTrace(prev, type, "idle_released"),
      },
      effects: [
        "abortThread",
        "abortHistory",
        "stopPolling",
        "markThreadIdleReleased",
        "syncLiveStore",
        "releasePresence",
        "updateComposer",
        "renderMessages",
        "syncTabState",
      ],
    };
  }

  if (type === "SIDE_CLOSED" || type === "THREAD_DELETED") {
    return {
      state: {
        ...prev,
        availability: "closed",
        missingReason: "",
        threadFetch: { status: "idle", requestId: prev.threadFetch.requestId, error: "" },
        historyFetch: { ...prev.historyFetch, status: "idle" },
        trace: appendTrace(prev, type, "closed"),
      },
      effects: ["abortThread", "abortHistory", "stopPolling", "releasePresence", "syncTabState"],
    };
  }

  if (type === "MARK_STALE") {
    return {
      state: { ...prev, freshness: "stale" },
      effects: [],
    };
  }

  return { state: prev, effects: [] };
}

// ---- 按 (scope, threadId) 维度的共享资源租约（多面板同时打开同一会话时互不误伤） ----
/** @type {Map<string, Set<string>>} */
const sessionLeases = new Map<any, any>();

/**
 * @param {string | null | undefined} scope
 * @param {string | null | undefined} threadId
 * @returns {string}
 */
function leaseKey(scope?: any, threadId?: any): any {
  return scope && threadId ? JSON.stringify([scope, threadId]) : "";
}

/**
 * @param {string | null | undefined} scope
 * @param {string | null | undefined} threadId
 * @param {string | null | undefined} ownerId
 * @returns {number}
 */
export function acquireSessionLease(scope?: any, threadId?: any, ownerId?: any): any {
  const key: any = leaseKey(scope, threadId);
  if (!key || !ownerId) return 0;
  let owners: any = sessionLeases.get(key);
  if (!owners) {
    owners = new Set<any>();
    sessionLeases.set(key, owners);
  }
  owners.add(ownerId);
  return owners.size;
}

/**
 * @param {string | null | undefined} scope
 * @param {string | null | undefined} threadId
 * @param {string | null | undefined} ownerId
 * @returns {number}
 */
export function releaseSessionLease(scope?: any, threadId?: any, ownerId?: any): any {
  const key: any = leaseKey(scope, threadId);
  if (!key || !ownerId) return 0;
  const owners: any = sessionLeases.get(key);
  if (!owners) return 0;
  owners.delete(ownerId);
  if (!owners.size) {
    sessionLeases.delete(key);
    return 0;
  }
  return owners.size;
}

/**
 * @param {string | null | undefined} scope
 * @param {string | null | undefined} threadId
 * @returns {number}
 */
export function getSessionLeaseCount(scope?: any, threadId?: any): any {
  const key: any = leaseKey(scope, threadId);
  return key ? sessionLeases.get(key)?.size || 0 : 0;
}

/**
 * @param {string | null | undefined} scope
 * @param {string | null | undefined} threadId
 * @returns {string[]}
 */
export function getSessionLeaseOwners(scope?: any, threadId?: any): any {
  const key: any = leaseKey(scope, threadId);
  return key ? [...(sessionLeases.get(key) || [])] : [];
}

// ---- 单一权威会话元数据归并与快照合并纯函数（主会话 / live-ingest / 侧边面板共用） ----

/**
 * @param {MissingThreadErrorLike | null | undefined} error
 * @param {string | null | undefined} id
 * @param {SessionPaneMode} [mode]
 * @param {ThreadRecord | null} [thread]
 * @param {string | null} [expectedScope]
 * @returns {boolean}
 */
export function isMissingThreadErrorForSession(error?: any, id?: any, mode: any = "side", thread: any = null, expectedScope: any = null): any {
  const code: any = Number(error?.code);
  if (!id || [401, 403].includes(code) || (code >= 500 && code !== 503)) return false;
  if (typeof error?.readThreadId === "string" && error.readThreadId !== id) return false;
  if (expectedScope && typeof error?.readThreadScope === "string" && error.readThreadScope !== expectedScope) return false;
  const message: any = typeof error?.message === "string" ? error.message : "";
  const missing: any = [...message.matchAll(/(thread not loaded:|unknown thread:|no rollout found for thread id )\s*["']?([A-Za-z0-9_-]+)/gi)];
  if (missing.length && !missing.some((match: any) => match[2] === id)) return false;
  const isAgyHardMissing404: any =
    code === 404 && id.startsWith("antigravity-") && (message.includes("会话已永久删除") || message.includes("会话不存在或已删除"));
  if (mode === "side" && thread?.ephemeral === false) return code === 410 || isAgyHardMissing404;
  if (code === 410) return true;
  if (code === 503) return mode === "side" && missing.some((match: any) => match[2] === id);
  if (error?.reason === "side_thread_expired") return mode === "side";
  if (code === 404) {
    if (error?.readThreadId !== id && !missing.some((match: any) => match[2] === id)) return false;
    // agy 1.5.20/1.5.23 对未知 sessionId 统一返回 -32002（后端映射为 404），
    // Elves 后端对不存在/已永久删除的 Antigravity 会话亦返回中文 404 文案；
    // 仅在归属当前 antigravity 会话（兼容 rebind 后的 thread.nativeId）且文案未指向其他会话 ID 时判为会话缺失，不误判普通裸 404。
    let isAntigravityMissing: any = false;
    if (id.startsWith("antigravity-")) {
      if (message.includes("会话不存在或已删除") || message.includes("会话已永久删除")) {
        isAntigravityMissing = true;
      } else if (/(?:session not found|trajectory not found|conversation\s+["']?[^"'\s]+["']?\s+not found)/i.test(message)) {
        const candidateIds = new Set<any>([id]);
        if (id.startsWith("antigravity-agent-")) {
          const sep: any = id.indexOf("__");
          if (sep >= 0 && sep + 2 < id.length) candidateIds.add(id.slice(sep + 2));
        } else {
          const suffix: any = id.slice("antigravity-".length);
          if (suffix) candidateIds.add(suffix);
        }
        if (typeof thread?.nativeId === "string" && thread.nativeId.trim()) {
          candidateIds.add(thread.nativeId.trim());
        }
        const mentioned: any = [
          ...message.matchAll(/(?:session not found:|trajectory not found:)\s*["']?([^"'\s,;)]+)/gi),
          ...message.matchAll(/conversation\s+["']?([^"'\s,;)]+)["']?\s+not found/gi),
        ]
          .map((match: any) => match[1].replace(/[.:]+$/, ""))
          .filter(Boolean);
        isAntigravityMissing = !mentioned.length || mentioned.some((token: any) => candidateIds.has(token));
      }
    }
    return missing.some((match: any) => match[2] === id) || message.includes("会话已关闭或不存在") || isAntigravityMissing;
  }
  return false;
}

/**
 * 将 `thread/settings/updated` 事件中的设置与原生能力增量合并到线程快照；
 * 对 `permissionMode` 执行 `permissionRevision` 单调保护（R27-Q1 统一口径），避免迟到旧事件回退新权限。
 *
 * @param {ThreadRecord} thread
 * @param {ThreadMetaEventParams | null | undefined} params
 * @returns {ThreadRecord}
 */
export function applyThreadSettingsUpdate(thread?: any, params?: any): any {
  /** @type {ThreadRecord} */
  const next: any = { ...thread };
  if (!params || typeof params !== "object") return next;
  if (typeof params.fastMode === "boolean") next.fastMode = params.fastMode;
  const nextRev: any = Number.isSafeInteger(params.permissionRevision) ? /** @type {number} */ (params.permissionRevision) : null;
  const curRev: any = Number.isSafeInteger(next.permissionRevision) ? /** @type {number} */ (next.permissionRevision) : -1;
  const permissionRevAllowed = nextRev === null || nextRev >= curRev;
  if (typeof params.permissionMode === "string" && permissionRevAllowed) {
    next.permissionMode = params.permissionMode;
    if (nextRev !== null) next.permissionRevision = nextRev;
  }
  // 用户要求（P1 方案 A）：实时事件携带的 nativeSettings（含 Antigravity/Claude 待生效 changes.permissionMode）
  // 遵循与 permissionMode 相同的 permissionRevision 单调保护，防止乱序旧事件回退待生效/已生效状态。
  if (params.nativeSettings && typeof params.nativeSettings === "object" && permissionRevAllowed) {
    next.nativeSettings = params.nativeSettings;
    if (nextRev !== null) next.permissionRevision = nextRev;
  }
  if (typeof params.model === "string" && params.model) next.model = params.model;
  if (typeof params.reasoningEffort === "string") next.reasoningEffort = params.reasoningEffort;
  if (params.nativeCapabilities && typeof params.nativeCapabilities === "object") {
    const isMainThread: any = next.viewKind !== "side" && next.viewKind !== "subagent" && next.serviceSide !== true;
    const isEphemeralSide = next.ephemeral === true;
    const hasNativeId: any =
      typeof next.nativeId === "string" ? next.nativeId !== "" : next.capabilities?.forkThread === true || next.capabilities?.fork === true;
    next.nativeCapabilities = {
      ...(next.nativeCapabilities || {}),
      ...params.nativeCapabilities,
      ...(isEphemeralSide && typeof params.nativeCapabilities.goal === "boolean" ? { goal: false } : {}),
    };
    const hasForkUpdate = typeof params.nativeCapabilities.fork === "boolean";
    const hasForkHistoryUpdate = typeof params.nativeCapabilities.forkHistory === "boolean";
    const nextForkThread: any = hasForkUpdate
      ? params.nativeCapabilities.fork && hasNativeId && isMainThread
      : typeof next.nativeCapabilities.fork === "boolean"
        ? next.nativeCapabilities.fork && hasNativeId && isMainThread
        : next.capabilities?.forkThread === true;
    const nextForkHistory: any =
      (typeof next.nativeCapabilities.forkHistory === "boolean" ? next.nativeCapabilities.forkHistory : next.capabilities?.forkHistory === true) &&
      nextForkThread;
    next.capabilities = {
      ...(next.capabilities || {}),
      ...(typeof params.nativeCapabilities.goal === "boolean" ? { goalComposer: params.nativeCapabilities.goal && !isEphemeralSide } : {}),
      ...(typeof params.nativeCapabilities.compact === "boolean" ? { compact: params.nativeCapabilities.compact } : {}),
      ...(hasForkUpdate ? { forkThread: nextForkThread } : {}),
      ...(hasForkUpdate || hasForkHistoryUpdate ? { forkHistory: nextForkHistory } : {}),
      ...(typeof params.nativeCapabilities.side === "boolean" ? { sideThreads: params.nativeCapabilities.side && hasNativeId && isMainThread } : {}),
    };
  }
  return next;
}

/**
 * @param {ThreadRecord | null | undefined} thread
 * @param {string} method
 * @param {ThreadMetaEventParams} [params]
 * @param {{ nativeError?: { terminal?: boolean } | null }} [options]
 * @returns {ThreadRecord | null | undefined}
 */
export function mergeThreadMetaEvent(thread?: any, method?: any, params: any = {}, { nativeError = null }: any = {}): any {
  if (!thread || typeof thread !== "object") return thread;
  if (method === "remote/sidebarChanged" && typeof params.title === "string") {
    return params.title !== thread.title ? { ...thread, title: params.title } : thread;
  }
  if (method === "thread/name/updated") {
    const nextTitle: any = params.threadName ?? params.name ?? params.title;
    if (typeof nextTitle === "string" && nextTitle !== thread.title) {
      return { ...thread, title: nextTitle };
    }
    return thread;
  }
  if (method === "thread/status/changed" && params.status) {
    /** @type {ThreadRecord} */
    const next: any = { ...thread, status: params.status };
    if (Object.hasOwn(params, "passiveActiveTurnId")) {
      next.passiveActiveTurnId = typeof params.passiveActiveTurnId === "string" && params.passiveActiveTurnId ? params.passiveActiveTurnId : null;
      next.passiveStartedAtMs = typeof params.passiveStartedAtMs === "number" && Number.isFinite(params.passiveStartedAtMs) ? params.passiveStartedAtMs : null;
    }
    return next;
  }
  if (method === "turn/started" || method === "turn/completed") {
    return {
      ...thread,
      status: { type: method === "turn/started" ? "active" : "idle" },
      passiveActiveTurnId: null,
      passiveStartedAtMs: null,
    };
  }
  if (nativeError?.terminal) {
    return { ...thread, status: { type: "idle" }, passiveActiveTurnId: null, passiveStartedAtMs: null };
  }
  if ((method === "thread/readState/updated" || method === "thread/readState/changed") && params.readState) {
    return { ...thread, readState: params.readState, hasUnreadTurn: params.readState?.firstUnread != null };
  }
  if (method === "thread/settings/updated") {
    return applyThreadSettingsUpdate(thread, params);
  }
  if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
    return { ...thread, goal: method === "thread/goal/updated" ? params.goal : null };
  }
  if (method === "thread/tokenUsage/updated") {
    return { ...thread, tokenUsage: params.tokenUsage };
  }
  if (method === "remote/scheduledMessagesChanged" && typeof params?.revision === "number" && Number.isSafeInteger(params.revision)) {
    return {
      ...thread,
      scheduledMessageRevision: params.revision,
      ...(params.summary !== undefined ? { scheduledMessageSummary: params.summary } : {}),
    };
  }
  return thread;
}

/**
 * @param {{ queueEpoch?: unknown, queueRevision?: unknown } | null | undefined} snapshot
 * @returns {snapshot is VersionedQueueSnapshot}
 */
export function isVersionedQueueSnapshot(snapshot?: any): any {
  return Boolean(
    snapshot &&
      typeof snapshot.queueEpoch === "string" &&
      snapshot.queueEpoch.length > 0 &&
      typeof snapshot.queueRevision === "number" &&
      Number.isSafeInteger(snapshot.queueRevision) &&
      snapshot.queueRevision >= 0,
  );
}

/**
 * 统一对会话面板应用排队快照并在需要时触发兜底 reloadQueue：
 * - 非权威路径（authoritative: false）：尊重 queueSyncPending、readVersion/版本号门控与 outcome.needsReload；
 * - 权威路径（authoritative: true）：携带 queuedMessages 数组时直接权威覆盖，否则按 reloadWhenMissing 触发重读。
 *
 * @param {{
 *   state?: { queueVersion?: number } | null,
 *   applyQueueSnapshot?: (messages: unknown[], edits: unknown, snapshot: unknown, options: { authoritative: boolean, readVersion: number, threadId: string }) => { needsReload?: boolean } | null | undefined,
 *   reloadQueue?: () => Promise<unknown>,
 * } | null | undefined} target
 * @param {string} threadId
 * @param {{ queuedMessages?: unknown, queuedEdits?: unknown, queueSyncPending?: unknown, queueEpoch?: unknown, queueRevision?: unknown } | null | undefined} result
 * @param {{ authoritative?: boolean, readVersion?: number, reloadWhenMissing?: boolean }} [options]
 * @returns {boolean}
 */
export function applyPaneQueueSnapshotOrReload(
  target?: any,
  threadId?: any,
  result?: any,
  { authoritative = false, readVersion = 0, reloadWhenMissing = false }: any = {},
): any {
  if (!target) return false;
  let needsReload: any = !authoritative && Boolean(result?.queueSyncPending);
  const queuedMessages: any = result?.queuedMessages;
  const queuedEdits: any = result?.queuedEdits;
  if (Array.isArray(queuedMessages)) {
    if (authoritative || readVersion === target.state?.queueVersion || isVersionedQueueSnapshot(result)) {
      const outcome: any = target.applyQueueSnapshot?.(queuedMessages, queuedEdits, result, {
        authoritative,
        readVersion,
        threadId,
      });
      if (!authoritative && outcome?.needsReload) needsReload = true;
    } else {
      needsReload = true;
    }
  } else if (reloadWhenMissing) {
    needsReload = true;
  }
  if (needsReload) {
    void target.reloadQueue?.().catch(() => {});
  }
  return needsReload;
}

// 唯一排队快照版本/过期判断纯函数（供 live-ingest、session-reader、队列动作与面板回执共用）：
// 完整保留原 applyQueueSnapshot 语义：
// 1. 已作废 epoch（retiredEpochs.has）直接静默忽略（ignore，不触发重读）；
// 2. 同 epoch 且 revision <= currentVersion.queueRevision 直接静默忽略（ignore）；
// 3. 已有版本后跨 epoch：非权威来源（事件/回执）或权威读取期间队列版本已变化 -> 拒收并要求权威重读（needsReload）；
//    权威读取且读取期间未变化 -> 接受新 epoch，并返回待作废的旧 epoch（retireEpoch）；
// 4. 已有版本后收到无版本快照 -> 拒收并要求权威重读（needsReload）。
/**
 * @param {QueueSnapshotEvaluationOptions} [options]
 * @returns {QueueSnapshotEvaluationResult}
 */
export function evaluateQueueSnapshot({
  currentVersion = null,
  retiredEpochs = null,
  snapshot = null,
  authoritative = false,
  readVersion = null,
  currentQueueVersion = null,
}: any = {}): any {
  const normalizedCurrent: any = isVersionedQueueSnapshot(currentVersion)
    ? { queueEpoch: currentVersion.queueEpoch, queueRevision: currentVersion.queueRevision }
    : null;
  if (isVersionedQueueSnapshot(snapshot)) {
    if (retiredEpochs && typeof retiredEpochs.has === "function" && retiredEpochs.has(snapshot.queueEpoch)) {
      return { decision: "ignore", nextVersion: normalizedCurrent, retireEpoch: null };
    }
    if (normalizedCurrent && normalizedCurrent.queueEpoch === snapshot.queueEpoch && snapshot.queueRevision <= normalizedCurrent.queueRevision) {
      return { decision: "ignore", nextVersion: normalizedCurrent, retireEpoch: null };
    }
    if (normalizedCurrent && normalizedCurrent.queueEpoch !== snapshot.queueEpoch) {
      const readStale: any = readVersion !== null && currentQueueVersion !== null && readVersion !== currentQueueVersion;
      if (!authoritative || readStale) {
        return { decision: "needsReload", nextVersion: normalizedCurrent, retireEpoch: null };
      }
      return {
        decision: "apply",
        nextVersion: { queueEpoch: snapshot.queueEpoch, queueRevision: snapshot.queueRevision },
        retireEpoch: normalizedCurrent.queueEpoch,
      };
    }
    return {
      decision: "apply",
      nextVersion: { queueEpoch: snapshot.queueEpoch, queueRevision: snapshot.queueRevision },
      retireEpoch: null,
    };
  }
  if (normalizedCurrent) {
    return { decision: "needsReload", nextVersion: normalizedCurrent, retireEpoch: null };
  }
  return { decision: "apply", nextVersion: null, retireEpoch: null };
}

/**
 * @param {QueueMessageRecord | null | undefined} message
 * @returns {number}
 */
function validRemoteImageCount(message?: any): any {
  return Array.isArray(message?.remoteImages)
    ? message.remoteImages.filter((image: any) => image && typeof image.source === "string" && typeof image.url === "string" && image.url).length
    : 0;
}

/**
 * @param {QueueMessageRecord | null | undefined} message
 * @returns {number}
 */
function validFileAttachmentCount(message?: any): any {
  return Array.isArray(message?.context?.fileAttachments) ? message.context.fileAttachments.length : 0;
}

/**
 * @param {QueueMessageRecord | null | undefined} previous
 * @param {QueueMessageRecord | null | undefined} next
 * @returns {boolean}
 */
function messageHasRicherAttachments(previous?: any, next?: any): any {
  if (!previous || !next) return false;
  const prevImages: any = validRemoteImageCount(previous);
  const nextImages: any = validRemoteImageCount(next);
  if (nextImages < prevImages) return false;
  const prevFiles: any = validFileAttachmentCount(previous);
  const nextFiles: any = validFileAttachmentCount(next);
  if (nextFiles < prevFiles) return false;
  return nextImages > prevImages || nextFiles > prevFiles;
}

// 防御纵深：同 epoch、同 revision 下若先到达的事件快照缺失 remoteImages/fileAttachments，
// 随后同版本 HTTP 回执或权威读取补齐了附件元信息，允许在不改变单调版本号的前提下原位补全展示数据。
/**
 * @param {QueueMessageRecord[] | null | undefined} previousMessages
 * @param {QueueMessageRecord[] | null | undefined} nextMessages
 * @returns {boolean}
 */
export function hasRicherQueueAttachments(previousMessages?: any, nextMessages?: any): any {
  if (!Array.isArray(previousMessages) || !Array.isArray(nextMessages) || !previousMessages.length || previousMessages.length !== nextMessages.length)
    return false;
  let improved: any = false;
  for (let index: any = 0; index < previousMessages.length; index++) {
    const prev: any = previousMessages[index],
      next: any = nextMessages[index];
    if (!prev?.id || prev.id !== next?.id) return false;
    if (validRemoteImageCount(next) < validRemoteImageCount(prev) || validFileAttachmentCount(next) < validFileAttachmentCount(prev)) return false;
    if (messageHasRicherAttachments(prev, next)) improved = true;
  }
  return improved;
}

/**
 * @param {QueueEditRecord[] | null | undefined} previousEdits
 * @param {QueueEditRecord[] | null | undefined} nextEdits
 * @returns {boolean}
 */
export function hasRicherQueueEditAttachments(previousEdits?: any, nextEdits?: any): any {
  if (!Array.isArray(previousEdits) || !Array.isArray(nextEdits) || !previousEdits.length || previousEdits.length !== nextEdits.length) return false;
  let improved: any = false;
  for (let index: any = 0; index < previousEdits.length; index++) {
    const prev: any = previousEdits[index],
      next: any = nextEdits[index];
    if (!prev?.editId || !next || prev.editId !== next.editId) return false;
    if (
      validRemoteImageCount(next.message) < validRemoteImageCount(prev.message) ||
      validFileAttachmentCount(next.message) < validFileAttachmentCount(prev.message)
    )
      return false;
    if (messageHasRicherAttachments(prev.message, next.message)) improved = true;
  }
  return improved;
}

/**
 * @param {QueueMessageRecord | null | undefined} message
 * @returns {boolean}
 */
export function isQueueMessageUnconfirmed(message?: any): any {
  return Boolean(
    message &&
      (message.submission?.status === "sending" || message.submission?.status === "outcome-unknown" || message.remoteDeliveryState === "outcome-unknown"),
  );
}

/**
 * @param {QueueMessageRecord | null | undefined} message
 * @returns {string | null}
 */
export function visibleQueueMessageKey(message?: any): any {
  return message?.clientUserMessageId ?? message?.submissionOptions?.clientUserMessageId ?? (!message?.serverQueuedMessageId ? (message?.id ?? null) : null);
}

/**
 * @param {QueueMessageRecord[] | null | undefined} previousMessages
 * @param {QueueMessageRecord[] | null | undefined} nextMessages
 * @returns {boolean}
 */
export function sameVisibleQueueMessages(previousMessages?: any, nextMessages?: any): any {
  if (!Array.isArray(previousMessages) || !Array.isArray(nextMessages) || previousMessages.length !== nextMessages.length) return false;
  for (let index: any = 0; index < previousMessages.length; index++) {
    const prev: any = previousMessages[index],
      next: any = nextMessages[index];
    if (visibleQueueMessageKey(prev) !== visibleQueueMessageKey(next)) return false;
    if (
      Boolean(prev?.paused) !== Boolean(next?.paused) ||
      Boolean(prev?.manualPaused) !== Boolean(next?.manualPaused) ||
      (prev?.submission?.status ?? null) !== (next?.submission?.status ?? null) ||
      (prev?.remoteDeliveryState ?? null) !== (next?.remoteDeliveryState ?? null)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * @param {QueueEditRecord[] | null | undefined} previousEdits
 * @param {QueueEditRecord[] | null | undefined} nextEdits
 * @returns {boolean}
 */
export function sameVisibleQueueEdits(previousEdits?: any, nextEdits?: any): any {
  if (!Array.isArray(nextEdits)) return true;
  const prevList: any = Array.isArray(previousEdits) ? previousEdits : [];
  if (prevList.length !== nextEdits.length) return false;
  for (let index: any = 0; index < prevList.length; index++) {
    const prev: any = prevList[index],
      next: any = nextEdits[index];
    if (
      (prev?.editId ?? null) !== (next?.editId ?? null) ||
      (prev?.state ?? prev?.editState ?? null) !== (next?.state ?? next?.editState ?? null) ||
      Boolean(prev?.message?.paused) !== Boolean(next?.message?.paused)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * @param {ThreadRecord | null | undefined} latest
 * @param {ThreadRecord | null | undefined} prevThread
 * @param {ReconcileThreadReadOptions} [options]
 * @returns {ThreadRecord | null | undefined}
 */
export function reconcileThreadReadSnapshot(
  latest?: any,
  prevThread?: any,
  {
    usageChanged = false,
    notifiedTokenUsage = undefined,
    runtimeChanged = false,
    notifiedStatus = null,
    notifiedPassiveTurnId = undefined,
    notifiedPassiveStartedAtMs = null,
    goalChanged = false,
    notifiedGoal = undefined,
    queueChanged = false,
    notifiedQueue = null,
    notifiedQueueEdits = null,
    notifiedQueueRevision = null,
    fastChanged = false,
    notifiedFastMode = undefined,
    readMarkChanged = false,
  }: any = {},
): any {
  if (!latest || typeof latest !== "object") return latest;
  if (usageChanged && notifiedTokenUsage !== undefined) {
    latest.tokenUsage = notifiedTokenUsage;
  }
  if (runtimeChanged && notifiedStatus) {
    latest.status = notifiedStatus;
    const rawNotified: any = typeof notifiedStatus === "object" && notifiedStatus.status ? notifiedStatus.status : notifiedStatus;
    const notifiedType: any = typeof rawNotified === "string" ? rawNotified : rawNotified?.type;
    const isNotifiedActive =
      (typeof notifiedPassiveTurnId === "string" && Boolean(notifiedPassiveTurnId)) ||
      (typeof notifiedType === "string" && ["active", "inProgress", "running"].includes(notifiedType));
    if (notifiedPassiveTurnId !== undefined) {
      latest.passiveActiveTurnId = notifiedPassiveTurnId;
      latest.passiveStartedAtMs = notifiedPassiveStartedAtMs;
    } else if (typeof notifiedType === "string" && ["idle", "completed", "failed", "interrupted"].includes(notifiedType)) {
      latest.passiveActiveTurnId = null;
      latest.passiveStartedAtMs = null;
    }
    if (
      typeof notifiedType === "string" &&
      ["active", "inProgress", "running", "idle", "completed", "failed", "interrupted", "waiting", "pending"].includes(notifiedType)
    ) {
      const prevPriority = latest.priority && typeof latest.priority === "object" ? latest.priority : {};
      const { attentionState: _staleAttention, ...restPriority } = prevPriority;
      latest.priority = {
        ...restPriority,
        status: notifiedStatus,
        active: isNotifiedActive,
      };
    }
    if (isNotifiedActive) {
      // 在途 /api/read/thread 返回的空闲旧快照不得复活被动唤醒或新轮次已撤下的编辑入口。
      latest.messageEditReady = false;
      latest.editableMessage = null;
    }
  }
  // 详情响应未携带 backgroundTaskItems（如 Codex 临时超时未回填）时保留当前同会话轮询快照，
  // 防止 2 秒轮询把后台终端状态周期性抹除（与主会话 history.js 保持一致）。
  if (!runtimeChanged && prevThread?.id === latest.id && !Object.hasOwn(latest, "backgroundTaskItems") && Array.isArray(prevThread?.backgroundTaskItems)) {
    latest.backgroundTaskItems = prevThread.backgroundTaskItems;
  }
  if (goalChanged && notifiedGoal !== undefined) {
    latest.goal = notifiedGoal;
  }
  if (queueChanged && notifiedQueue) {
    const serverNewerRev: any =
      typeof latest.queueRevision === "number" &&
      Number.isSafeInteger(latest.queueRevision) &&
      typeof notifiedQueueRevision === "number" &&
      Number.isSafeInteger(notifiedQueueRevision) &&
      latest.queueRevision > notifiedQueueRevision;
    if (!serverNewerRev) {
      latest.queuedMessages = notifiedQueue;
      if (notifiedQueueEdits) latest.queuedEdits = notifiedQueueEdits;
      if (Array.isArray(notifiedQueue) && notifiedQueue.some(isQueueMessageUnconfirmed)) {
        // 与 preserveCurrentQueue() 同源：在途旧 /api/read/thread 快照撞上更新的未确认队列事件时不得复活编辑入口。
        latest.messageEditReady = false;
        latest.editableMessage = null;
      }
    }
  }
  if (fastChanged && typeof notifiedFastMode === "boolean") {
    latest.fastMode = notifiedFastMode;
  }
  if (prevThread && prevThread.id === latest.id) {
    // 单调保护：在途 /api/read/thread 返回旧 revision 时不得回退刚更新的权限模式与定时消息摘要。
    const latestPermRev: any =
      typeof latest.permissionRevision === "number" && Number.isSafeInteger(latest.permissionRevision) ? latest.permissionRevision : -1;
    if (
      typeof prevThread.permissionRevision === "number" &&
      Number.isSafeInteger(prevThread.permissionRevision) &&
      prevThread.permissionRevision > latestPermRev &&
      typeof prevThread.permissionMode === "string"
    ) {
      latest.permissionMode = prevThread.permissionMode;
      latest.permissionRevision = prevThread.permissionRevision;
      if (Object.hasOwn(prevThread, "nativeSettings")) {
        latest.nativeSettings = prevThread.nativeSettings;
      }
    }
    const latestSchedRev: any =
      typeof latest.scheduledMessageRevision === "number" && Number.isSafeInteger(latest.scheduledMessageRevision) ? latest.scheduledMessageRevision : -1;
    if (
      typeof prevThread.scheduledMessageRevision === "number" &&
      Number.isSafeInteger(prevThread.scheduledMessageRevision) &&
      prevThread.scheduledMessageRevision > latestSchedRev
    ) {
      latest.scheduledMessageSummary = prevThread.scheduledMessageSummary;
      latest.scheduledMessageRevision = prevThread.scheduledMessageRevision;
    }
    // /api/read/thread 不返回 sessionMetrics（由 /api/read/sessionMetrics 独立提供），缺省时保留当前快照。
    if (!Object.hasOwn(latest, "sessionMetrics") && prevThread.sessionMetrics) {
      latest.sessionMetrics = prevThread.sessionMetrics;
    }
    if (readMarkChanged && prevThread.hasUnreadTurn === false) {
      latest.hasUnreadTurn = false;
      if (latest.unread === true) {
        latest.unread = false;
      }
      if (latest.priority && typeof latest.priority === "object" && latest.priority.attentionState === "unread") {
        const { attentionState: _staleUnread, ...restPriority } = latest.priority;
        latest.priority = restPriority;
      }
    }
  }
  return latest;
}

/**
 * @param {ThreadRecord | null | undefined} thread
 * @returns {ThreadRecord | null | undefined}
 */
export function stripLiveThreadFields(thread?: any): any {
  if (!thread || typeof thread !== "object") return thread;
  return {
    ...thread,
    status: { type: "idle" },
    hasUnreadTurn: false,
    requests: [],
    priority: null,
    externalWriter: false,
    externalHolders: [],
    lastTurnOutcome: null,
    backgroundTaskItems: [],
    backgroundTasks: [],
    queuedMessages: [],
    goal: null,
    scheduledMessageSummary: null,
    scheduledMessageRevision: null,
    passiveActiveTurnId: null,
    passiveStartedAtMs: null,
  };
}

// ---- 单源多视图广播通道（同一 (scope, threadId) 多个面板共享权威写入更新） ----
/** @type {Map<string, Map<string, SessionStoreListener>>} */
const sessionSubscribers = new Map<any, any>();

/**
 * @param {string | null | undefined} scope
 * @param {string | null | undefined} threadId
 * @param {string | null | undefined} ownerId
 * @param {SessionStoreListener} listener
 * @returns {() => void}
 */
export function subscribeSessionStore(scope?: any, threadId?: any, ownerId?: any, listener?: any): any {
  const key: any = leaseKey(scope, threadId);
  if (!key || !ownerId || typeof listener !== "function") return () => {};
  let bucket: any = sessionSubscribers.get(key);
  if (!bucket) {
    bucket = new Map<any, any>();
    sessionSubscribers.set(key, bucket);
  }
  bucket.set(ownerId, listener);
  return () => {
    const current: any = sessionSubscribers.get(key);
    if (!current) return;
    if (current.get(ownerId) === listener) current.delete(ownerId);
    if (!current.size) sessionSubscribers.delete(key);
  };
}

/**
 * @param {string | null | undefined} scope
 * @param {string | null | undefined} threadId
 * @param {string | null} [sourceOwnerId]
 * @param {string} [reason]
 * @returns {void}
 */
export function publishSessionStoreUpdate(scope?: any, threadId?: any, sourceOwnerId: any = null, reason: any = "sync"): any {
  const key: any = leaseKey(scope, threadId);
  const bucket: any = key ? sessionSubscribers.get(key) : null;
  if (!bucket?.size || !scope || !threadId) return;
  for (const [ownerId, listener] of [...bucket.entries()]) {
    if (sourceOwnerId && ownerId === sourceOwnerId) continue;
    try {
      listener({ scope, threadId, sourceOwnerId, reason });
    } catch (error: any) {
      const errObj = /** @type {{ name?: unknown, message?: unknown } | null | undefined} */ (error);
      /** @type {SessionSubscriberError} */
      const entry: any = {
        atMs: Date.now(),
        threadId: typeof threadId === "string" ? threadId : "",
        ownerId: String(ownerId || ""),
        sourceOwnerId: String(sourceOwnerId || ""),
        reason: String(reason || "sync"),
        errorType: typeof errObj?.name === "string" && errObj.name ? errObj.name : "Error",
        message: String(errObj?.message || error || "unknown").slice(0, 200),
      };
      subscriberErrors.push(entry);
      if (subscriberErrors.length > MAX_SUBSCRIBER_ERRORS) {
        subscriberErrors.splice(0, subscriberErrors.length - MAX_SUBSCRIBER_ERRORS);
      }
      recordDiagnostic("session_model.subscriber.error", {
        ...(entry.threadId ? { threadId: entry.threadId } : {}),
        errorType: entry.errorType,
        reason: "native-failed",
      });
    }
  }
}

/**
 * 创建面板本地已读/未读状态同步控制器（供 `conversation-pane.js` 复用，统一更新 `state.thread.hasUnreadTurn` 并镜像到 LiveStore）。
 *
 * @param {{
 *   state: any,
 *   isDisposed: () => boolean,
 *   currentThreadId: () => string,
 *   mirrorThreadMeta: (patch: { hasUnreadTurn: boolean }, options: { broadcast: boolean }) => void,
 *   syncTabState: (force: boolean) => void,
 * }} deps
 */
export function createPaneThreadUnreadControls({ state, isDisposed, currentThreadId, mirrorThreadMeta, syncTabState }: any): any {
  function setThreadUnreadLocally(unread?: any, { threadId = null, expectedMessageVersion = null, broadcast = true }: any = {}): any {
    if (isDisposed()) return false;
    const targetId: any = threadId || currentThreadId();
    if (!targetId || currentThreadId() !== targetId || state.thread?.id !== targetId) return false;
    if (expectedMessageVersion !== null && expectedMessageVersion !== state.messageVersion) return false;
    const previousUnread = state.thread.hasUnreadTurn === true;
    state.readMarkVersion += 1;
    state.thread = { ...state.thread, hasUnreadTurn: unread };
    mirrorThreadMeta({ hasUnreadTurn: unread }, { broadcast });
    syncTabState(true);
    return previousUnread !== unread;
  }

  return {
    markThreadReadLocally: (options: any = {}) => setThreadUnreadLocally(false, options),
    markThreadUnreadLocally: (options: any = {}) => setThreadUnreadLocally(true, options),
  };
}

/**
 * @param {{ messageVersion: number, claudeOrderVersion: number, turnVersions: Map<string, number>, itemVersions: Map<string, number>, turnFieldVersions: Map<string, number> }} state
 * @param {{ touchedTurns?: Set<string> | null, touchedItems?: Set<string> | null, touchedFields?: Set<string> | null }} [touched]
 * @returns {boolean}
 */
export function bumpStateTouchedVersions(state?: any, { touchedTurns = null, touchedItems = null, touchedFields = null }: any = {}): any {
  if (!touchedTurns?.size && !touchedItems?.size && !touchedFields?.size) return false;
  const nextVer = ++state.messageVersion;
  for (const id of touchedTurns || []) state.turnVersions.set(id, nextVer);
  for (const key of touchedItems || []) state.itemVersions.set(key, nextVer);
  for (const key of touchedFields || []) {
    state.turnFieldVersions.set(key, nextVer);
    if (key === "$session:claudeOrder") state.claudeOrderVersion = nextVer;
  }
  return true;
}
