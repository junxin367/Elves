// ARCH-003 集中式操作门禁单一真源（纯 core 层，零 DOM 依赖）：
// 统一收口发送、排队、定时发送、运行中引导、停止生成、末条消息编辑、目标模式与分支回溯的全部权限规则，
// 消除发送区、+ 菜单、定时弹窗与消息操作栏各自拼装禁用条件导致的可用性漂移（含 UI-010 复合边界场景）。
// 模块分层约束：纯 core 层规则引擎，严禁反向导入 features/ 或 ui/。

/** 定时发送允许的最大未来时间窗口（24 小时，单位毫秒）。 */
export const SCHEDULE_MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

/** 稳定且机器可读的门禁状态码常量表。 */
export const ACTION_GUARD_CODES = Object.freeze({
  ALLOWED: "allowed",
  INSTANCE_DISABLED: "instance_disabled",
  OFFLINE: "offline",
  DELETING: "deleting",
  OWNED_ELSEWHERE: "owned_elsewhere",
  READ_ONLY: "read_only",
  THREAD_NOT_LOADED: "thread_not_loaded",
  THREAD_REQUIRED: "thread_required",
  EDITING_MESSAGE: "editing_message",
  EDITING: "editing",
  QUEUE_EDIT_LOADING: "queue_edit_loading",
  BUSY: "busy",
  STOPPING: "stopping",
  PERMISSIONS_SAVING: "permissions_saving",
  FAST_SAVING: "fast_saving",
  ATTACHMENTS_LOADING: "attachments_loading",
  PENDING_RECEIPT: "pending_receipt",
  QUOTES_CONFLICT: "quotes_conflict",
  EMPTY_DRAFT: "empty_draft",
  QUOTA_LIMITED: "quota_limited",
  NOT_RUNNING: "not_running",
  RUNNING_UNSUPPORTED: "running_unsupported",
  TURN_IN_PROGRESS: "turn_in_progress",
  COMPACTING: "compacting",
  PENDING_REQUESTS: "pending_requests",
  PASSIVE_TURN: "passive_turn",
  QUEUE_UNSUPPORTED: "queue_unsupported",
  SCHEDULED_UNSUPPORTED: "scheduled_unsupported",
  STEER_UNSUPPORTED: "steer_unsupported",
  GOAL_UNSUPPORTED: "goal_unsupported",
  EDIT_UNSUPPORTED: "edit_unsupported",
  FORK_UNSUPPORTED: "fork_unsupported",
  SIDE_THREAD_UNSUPPORTED: "side_thread_unsupported",
  TEMPORARY_SIDE_UNSUPPORTED: "temporary_side_unsupported",
  GOAL_MODE_CONFLICT: "goal_mode_conflict",
  SCHEDULE_MODE_CONFLICT: "schedule_mode_conflict",
  INVALID_SCHEDULE_TIME: "invalid_schedule_time",
  UNFINISHED_GOAL: "unfinished_goal",
  GOAL_RECOVERY_UNKNOWN: "goal_recovery_unknown",
  NOT_EDITABLE: "not_editable",
  FORK_TARGET_MISSING: "fork_target_missing",
  CLAUDE_MODELS_LOADING: "claude_models_loading",
});

/**
 * 统一的操作门禁判定结果。
 *
 * @typedef {Object} ActionGuardResult
 * @property {boolean} allowed - 是否允许执行该操作
 * @property {string} code - 稳定的门禁结果码（允许时为 "allowed"）
 * @property {string} reason - 面向用户的简体中文说明（允许时为空字符串）
 */

/**
 * @typedef {"codex" | "claude" | "antigravity"} ActionGuardBackend
 */

/**
 * 可选传入的会话快照子集，用于在调用方未显式展开布尔字段时自动推导默认语义。
 *
 * @typedef {Object} GuardThreadLike
 * @property {string} [id]
 * @property {string} [backend]
 * @property {string} [viewKind]
 * @property {boolean} [serviceSide]
 * @property {boolean | null} [ephemeral]
 * @property {boolean} [readOnly]
 * @property {string} [readOnlyReason]
 * @property {boolean | null} [externalWriter]
 * @property {boolean} [sideThreadClosed]
 * @property {boolean} [sideThreadExpired]
 * @property {boolean} [sideIdleReleased]
 * @property {string | { type?: string, status?: string | { type?: string }, activeFlags?: string[] } | null} [status]
 * @property {{ objective?: string, status?: string } | null} [goal]
 * @property {Array<{ paused?: boolean, manualPaused?: boolean }>} [queuedMessages]
 * @property {Array<{ resolved?: boolean }>} [requests]
 * @property {string | null} [activeTurnId]
 * @property {string | null} [passiveActiveTurnId]
 * @property {boolean} [quotaLimited]
 * @property {unknown} [editableMessage]
 * @property {boolean} [messageEditReady]
 * @property {{ state?: string } | null} [compaction]
 * @property {{
 *   queue?: boolean,
 *   supportsSteering?: boolean,
 *   goalComposer?: boolean,
 *   forkThread?: boolean,
 *   messageEdit?: boolean,
 *   compact?: boolean
 * } | null} [capabilities]
 */

/**
 * 归一化前的门禁输入对象（全部字段可选，缺失时采用安全默认值或从 thread 派生）。
 *
 * @typedef {Object} ActionGuardInput
 * @property {GuardThreadLike | null} [thread]
 * @property {string | null} [threadId]
 * @property {boolean} [connected]
 * @property {boolean} [instanceEnabled]
 * @property {string} [instanceDisabledReason]
 * @property {boolean} [readOnly]
 * @property {string} [readOnlyReason]
 * @property {boolean} [ownedElsewhere]
 * @property {boolean} [closed]
 * @property {boolean} [deleting]
 * @property {boolean} [creating]
 * @property {boolean} [hasThread]
 * @property {string} [backend]
 * @property {boolean} [running]
 * @property {boolean} [compacting]
 * @property {boolean} [busySending]
 * @property {boolean} [busyStopping]
 * @property {boolean} [pendingReceipt]
 * @property {boolean} [hasPendingRequests]
 * @property {boolean} [quotaLimited]
 * @property {boolean} [hasQueuedMessages]
 * @property {boolean} [queuePaused]
 * @property {number} [queuedCount]
 * @property {boolean} [hasUnfinishedGoal]
 * @property {boolean} [goalMode]
 * @property {boolean} [scheduling]
 * @property {number | null} [scheduledAtMs]
 * @property {number} [nowMs]
 * @property {boolean} [requireDraftForSchedule]
 * @property {boolean} [requireDraftForSteer]
 * @property {boolean} [editingMessage]
 * @property {boolean} [editingQueued]
 * @property {boolean} [editingQueuedLoading]
 * @property {boolean} [hasDraft]
 * @property {string} [draftText]
 * @property {boolean} [hasAttachments]
 * @property {boolean} [hasQuotes]
 * @property {boolean} [hasQuoteGoalConflict]
 * @property {boolean} [isLastUserMessageEditable]
 * @property {boolean} [hasForkTarget]
 * @property {string | null} [forkTurnId]
 * @property {boolean} [claudeModelsReady]
 * @property {boolean} [isSideThread]
 * @property {boolean} [isTemporarySideThread]
 * @property {boolean} [isSubagent]
 * @property {boolean} [passiveActiveTurn]
 * @property {string} [sendModePreference]
 * @property {boolean} [supportsSendMode]
 * @property {boolean} [supportsSteer]
 * @property {boolean} [supportsQueue]
 * @property {boolean} [supportsScheduled]
 * @property {boolean} [supportsGoal]
 * @property {boolean} [supportsEdit]
 * @property {boolean} [supportsFork]
 * @property {boolean} [supportsCompact]
 * @property {boolean} [attachmentsLoading]
 * @property {boolean} [permissionsSaving]
 * @property {boolean} [fastSaving]
 * @property {boolean} [goalRecoveryUnknown]
 */

/**
 * 归一化后的操作门禁只读快照。
 *
 * @typedef {Object} ActionGuardSnapshot
 * @property {boolean} connected
 * @property {boolean} instanceEnabled
 * @property {string} instanceDisabledReason
 * @property {boolean} readOnly
 * @property {string} readOnlyReason
 * @property {boolean} ownedElsewhere
 * @property {boolean} closed
 * @property {boolean} deleting
 * @property {boolean} creating
 * @property {boolean} hasThread
 * @property {ActionGuardBackend} backend
 * @property {boolean} running
 * @property {boolean} compacting
 * @property {boolean} busySending
 * @property {boolean} busyStopping
 * @property {boolean} pendingReceipt
 * @property {boolean} hasPendingRequests
 * @property {boolean} quotaLimited
 * @property {boolean} hasQueuedMessages
 * @property {boolean} queuePaused
 * @property {number} queuedCount
 * @property {boolean} hasUnfinishedGoal
 * @property {boolean} goalMode
 * @property {boolean} scheduling
 * @property {number | null} scheduledAtMs
 * @property {number} nowMs
 * @property {boolean} requireDraftForSchedule
 * @property {boolean} requireDraftForSteer
 * @property {boolean} editingMessage
 * @property {boolean} editingQueued
 * @property {boolean} editingQueuedLoading
 * @property {boolean} hasDraft
 * @property {boolean} hasQuoteGoalConflict
 * @property {boolean} isLastUserMessageEditable
 * @property {boolean} hasForkTarget
 * @property {boolean} claudeModelsReady
 * @property {boolean} isSideThread
 * @property {boolean} isTemporarySideThread
 * @property {boolean} isSubagent
 * @property {boolean} passiveActiveTurn
 * @property {"queue" | "steer"} sendModePreference
 * @property {boolean} supportsSendMode
 * @property {boolean} supportsSteer
 * @property {boolean} supportsQueue
 * @property {boolean} supportsScheduled
 * @property {boolean} supportsGoal
 * @property {boolean} supportsEdit
 * @property {boolean} supportsFork
 * @property {boolean} supportsCompact
 * @property {boolean} attachmentsLoading
 * @property {boolean} permissionsSaving
 * @property {boolean} fastSaving
 * @property {boolean} goalRecoveryUnknown
 */

/**
 * 全套组合操作门禁评估映射。
 *
 * @typedef {Object} ComposerGuardEvaluation
 * @property {ActionGuardSnapshot} snapshot
 * @property {ActionGuardResult} send
 * @property {ActionGuardResult} queue
 * @property {ActionGuardResult} schedule
 * @property {ActionGuardResult} steer
 * @property {ActionGuardResult} stop
 * @property {ActionGuardResult} editLastMessage
 * @property {ActionGuardResult} startGoal
 * @property {ActionGuardResult} forkOrRewind
 */

/** @type {ActionGuardResult} */
const ALLOWED_RESULT = Object.freeze({
  allowed: true,
  code: ACTION_GUARD_CODES.ALLOWED,
  reason: "",
});

/**
 * @param {string} code
 * @param {string} reason
 * @returns {ActionGuardResult}
 */
function deny(code, reason) {
  return Object.freeze({
    allowed: false,
    code,
    reason,
  });
}

/**
 * @param {unknown} value
 * @returns {ActionGuardBackend}
 */
export function normalizeBackend(value) {
  return value === "claude" || value === "antigravity" ? value : "codex";
}

/**
 * @param {GuardThreadLike | null | undefined} thread
 * @returns {boolean}
 */
function isThreadStatusRunning(thread) {
  if (!thread || thread.status == null) return false;
  const raw =
    typeof thread.status === "object" && thread.status !== null && "status" in thread.status ? (thread.status.status ?? thread.status) : thread.status;
  const statusType = typeof raw === "string" ? raw : raw && typeof raw === "object" ? raw.type : "";
  return statusType === "active" || statusType === "inProgress" || statusType === "running" || statusType === "pending";
}

/**
 * @param {GuardThreadLike | null | undefined} thread
 * @returns {boolean}
 */
function hasThreadPendingRequests(thread) {
  if (!thread) return false;
  if (Array.isArray(thread.requests) && thread.requests.some(req => req && !req.resolved)) {
    return true;
  }
  if (thread.status && typeof thread.status === "object") {
    if (thread.status.type === "waiting") return true;
    const flags = Array.isArray(thread.status.activeFlags) ? thread.status.activeFlags : [];
    if (flags.includes("waitingOnApproval") || flags.includes("waitingOnUserInput")) return true;
  }
  return false;
}

/**
 * @param {GuardThreadLike | null | undefined} thread
 * @param {{ onlyPersistentSide?: boolean }} [options]
 * @returns {boolean}
 */
export function hasThreadUnfinishedGoal(thread, { onlyPersistentSide = false } = {}) {
  if (onlyPersistentSide && thread?.ephemeral !== false) return false;
  const goal = thread?.goal;
  if (!goal || typeof goal !== "object") return false;
  const objective = typeof goal.objective === "string" ? goal.objective.trim() : "";
  const status = typeof goal.status === "string" ? goal.status : "";
  return Boolean(objective && status && status !== "complete" && status !== "completed");
}

/**
 * 统一的实例启用三态解析辅助（仅当明确返回 false 时视为已停用），
 * 消除 composer / send-controller / menu-controller / scheduled-message 之间 truthy 与 `!== false` 的语义分裂。
 *
 * @param {string | null | undefined} instanceId
 * @param {((id: string) => unknown) | null | undefined} checkInstanceEnabled
 * @returns {boolean}
 */
export function resolveInstanceEnabledFlag(instanceId, checkInstanceEnabled) {
  if (!instanceId || typeof checkInstanceEnabled !== "function") return true;
  return checkInstanceEnabled(instanceId) !== false;
}

/**
 * 统一的输入区门禁快照构造入口：合并上下文基础字段与局部覆写并立即规范化为不可变 ActionGuardSnapshot，
 * 避免各输入区控制器各自手写快照对象时遗漏字段或引入布尔口径漂移。
 *
 * @param {ActionGuardInput | null | undefined} [context]
 * @param {ActionGuardInput | null | undefined} [overrides]
 * @returns {ActionGuardSnapshot}
 */
export function buildComposerGuardSnapshot(context = {}, overrides = {}) {
  const base = context && typeof context === "object" ? context : {};
  const patch = overrides && typeof overrides === "object" ? overrides : {};
  return normalizeActionGuardSnapshot({ ...base, ...patch });
}

/**
 * 将原始输入对象归一化为结构完整、不可变的 ActionGuardSnapshot。
 * 显式传入的布尔字段始终优先于 thread 推导值，便于单测和各业务入口按需覆写；
 * 缺少明确标识的残缺快照对 hasThread / isLastUserMessageEditable / hasForkTarget 统一采用安全默认 false。
 *
 * @param {ActionGuardInput | ActionGuardSnapshot | null | undefined} [input]
 * @returns {ActionGuardSnapshot}
 */
export function normalizeActionGuardSnapshot(input) {
  const raw = input && typeof input === "object" ? /** @type {ActionGuardInput} */ (input) : {};
  const thread = raw.thread && typeof raw.thread === "object" ? raw.thread : null;

  const backend = normalizeBackend(raw.backend ?? thread?.backend);
  const creating = raw.creating === true;
  const hasThread =
    typeof raw.hasThread === "boolean" ? raw.hasThread : thread ? Boolean(thread.id) : typeof raw.threadId === "string" && raw.threadId.trim().length > 0;

  const isSubagent = typeof raw.isSubagent === "boolean" ? raw.isSubagent : thread?.viewKind === "subagent";
  const isSideThread =
    typeof raw.isSideThread === "boolean" ? raw.isSideThread : Boolean(thread && (thread.viewKind === "side" || thread.serviceSide === true));
  const isTemporarySideThread =
    typeof raw.isTemporarySideThread === "boolean" ? raw.isTemporarySideThread : Boolean(isSideThread && thread?.ephemeral !== false);

  const ownedElsewhere = typeof raw.ownedElsewhere === "boolean" ? raw.ownedElsewhere : thread?.externalWriter === true;
  const closed =
    typeof raw.closed === "boolean"
      ? raw.closed
      : Boolean(
          thread && (thread.sideThreadClosed === true || thread.sideThreadExpired === true || (thread.ephemeral !== false && thread.sideIdleReleased === true)),
        );
  const readOnly = typeof raw.readOnly === "boolean" ? raw.readOnly : Boolean(thread?.readOnly === true || isSubagent || closed);
  const readOnlyReason =
    typeof raw.readOnlyReason === "string" && raw.readOnlyReason.trim()
      ? raw.readOnlyReason.trim()
      : typeof thread?.readOnlyReason === "string" && thread.readOnlyReason.trim()
        ? thread.readOnlyReason.trim()
        : "";

  const threadQueueList = Array.isArray(thread?.queuedMessages) ? thread.queuedMessages : null;
  const queuedCount =
    typeof raw.queuedCount === "number" && Number.isFinite(raw.queuedCount) && raw.queuedCount >= 0
      ? Math.floor(raw.queuedCount)
      : typeof raw.hasQueuedMessages === "boolean"
        ? raw.hasQueuedMessages
          ? 1
          : 0
        : threadQueueList
          ? threadQueueList.length
          : 0;
  const hasQueuedMessages = typeof raw.hasQueuedMessages === "boolean" ? raw.hasQueuedMessages : queuedCount > 0;
  const queuePaused =
    typeof raw.queuePaused === "boolean"
      ? raw.queuePaused
      : Boolean(threadQueueList && threadQueueList.some(item => item?.paused === true || item?.manualPaused === true));

  const running = typeof raw.running === "boolean" ? raw.running : isThreadStatusRunning(thread);
  const hasPendingRequests = typeof raw.hasPendingRequests === "boolean" ? raw.hasPendingRequests : hasThreadPendingRequests(thread);
  const hasUnfinishedGoal = typeof raw.hasUnfinishedGoal === "boolean" ? raw.hasUnfinishedGoal : hasThreadUnfinishedGoal(thread);
  const passiveActiveTurn = typeof raw.passiveActiveTurn === "boolean" ? raw.passiveActiveTurn : Boolean(thread?.passiveActiveTurnId && !thread?.activeTurnId);

  const hasDraft =
    typeof raw.hasDraft === "boolean"
      ? raw.hasDraft
      : Boolean((typeof raw.draftText === "string" && raw.draftText.trim().length > 0) || raw.hasAttachments === true || raw.hasQuotes === true);

  const scheduledAtMs = typeof raw.scheduledAtMs === "number" && Number.isFinite(raw.scheduledAtMs) ? raw.scheduledAtMs : null;
  const nowMs = typeof raw.nowMs === "number" && Number.isFinite(raw.nowMs) ? raw.nowMs : Date.now();
  const scheduling = typeof raw.scheduling === "boolean" ? raw.scheduling : scheduledAtMs !== null;

  const supportsQueue =
    typeof raw.supportsQueue === "boolean"
      ? raw.supportsQueue
      : (backend === "claude" || backend === "antigravity") && typeof thread?.capabilities?.queue === "boolean"
        ? thread.capabilities.queue
        : true;
  const supportsSteer =
    typeof raw.supportsSteer === "boolean"
      ? raw.supportsSteer
      : typeof thread?.capabilities?.supportsSteering === "boolean"
        ? thread.capabilities.supportsSteering
        : true;
  const supportsScheduled = typeof raw.supportsScheduled === "boolean" ? raw.supportsScheduled : true;
  const supportsGoal =
    typeof raw.supportsGoal === "boolean"
      ? raw.supportsGoal
      : typeof thread?.capabilities?.goalComposer === "boolean"
        ? thread.capabilities.goalComposer
        : !isTemporarySideThread;
  const supportsEdit =
    typeof raw.supportsEdit === "boolean" ? raw.supportsEdit : typeof thread?.capabilities?.messageEdit === "boolean" ? thread.capabilities.messageEdit : true;
  const supportsFork =
    typeof raw.supportsFork === "boolean"
      ? raw.supportsFork
      : typeof thread?.capabilities?.forkThread === "boolean"
        ? thread.capabilities.forkThread
        : backend !== "claude";
  const supportsCompact =
    typeof raw.supportsCompact === "boolean" ? raw.supportsCompact : typeof thread?.capabilities?.compact === "boolean" ? thread.capabilities.compact : true;

  const quotaLimited = typeof raw.quotaLimited === "boolean" ? raw.quotaLimited : thread?.quotaLimited === true;
  const isLastUserMessageEditable =
    typeof raw.isLastUserMessageEditable === "boolean"
      ? raw.isLastUserMessageEditable
      : Boolean(thread && (thread.editableMessage || thread.messageEditReady === true));
  const hasForkTarget = typeof raw.hasForkTarget === "boolean" ? raw.hasForkTarget : typeof raw.forkTurnId === "string" && raw.forkTurnId.trim().length > 0;

  const instanceDisabledReason = typeof raw.instanceDisabledReason === "string" && raw.instanceDisabledReason.trim() ? raw.instanceDisabledReason.trim() : "";

  return Object.freeze({
    connected: raw.connected !== false,
    instanceEnabled: raw.instanceEnabled !== false,
    instanceDisabledReason,
    readOnly,
    readOnlyReason,
    ownedElsewhere,
    closed,
    deleting: raw.deleting === true,
    creating,
    hasThread,
    backend,
    running,
    compacting: raw.compacting === true,
    busySending: raw.busySending === true,
    busyStopping: raw.busyStopping === true,
    pendingReceipt: raw.pendingReceipt === true,
    hasPendingRequests,
    quotaLimited,
    hasQueuedMessages,
    queuePaused,
    queuedCount,
    hasUnfinishedGoal,
    goalMode: raw.goalMode === true,
    scheduling,
    scheduledAtMs,
    nowMs,
    requireDraftForSchedule: raw.requireDraftForSchedule === true,
    requireDraftForSteer: raw.requireDraftForSteer !== false,
    editingMessage: raw.editingMessage === true,
    editingQueued: raw.editingQueued === true,
    editingQueuedLoading: raw.editingQueuedLoading === true,
    hasDraft,
    hasQuoteGoalConflict: raw.hasQuoteGoalConflict === true,
    isLastUserMessageEditable,
    hasForkTarget,
    claudeModelsReady: raw.claudeModelsReady !== false,
    isSideThread,
    isTemporarySideThread,
    isSubagent,
    passiveActiveTurn,
    sendModePreference: raw.sendModePreference === "steer" ? "steer" : "queue",
    supportsSendMode: raw.supportsSendMode !== false,
    supportsSteer,
    supportsQueue,
    supportsScheduled,
    supportsGoal,
    supportsEdit,
    supportsFork,
    supportsCompact,
    attachmentsLoading: raw.attachmentsLoading === true,
    permissionsSaving: raw.permissionsSaving === true,
    fastSaving: raw.fastSaving === true,
    goalRecoveryUnknown: raw.goalRecoveryUnknown === true,
  });
}

/**
 * 校验写入类操作共享的环境前置条件（实例启用、在线、非删除锁定、非外部占用、非只读）。
 *
 * @param {ActionGuardSnapshot} s
 * @param {{ checkInstanceEnabled?: boolean, offlineReason?: string }} [options]
 * @returns {ActionGuardResult | null}
 */
function checkWritableEnvironment(s, options = {}) {
  const checkInstanceEnabled = options.checkInstanceEnabled !== false;
  if (checkInstanceEnabled && !s.instanceEnabled) {
    return deny(ACTION_GUARD_CODES.INSTANCE_DISABLED, s.instanceDisabledReason || "当前会话实例已在设置中停用");
  }
  if (!s.connected) {
    return deny(ACTION_GUARD_CODES.OFFLINE, options.offlineReason || "连接中断，恢复连接后可继续操作");
  }
  if (s.deleting) {
    return deny(ACTION_GUARD_CODES.DELETING, "此会话正在删除或待核对删除结果");
  }
  if (s.ownedElsewhere) {
    return deny(ACTION_GUARD_CODES.OWNED_ELSEWHERE, "当前会话已在另一个应用中打开");
  }
  if (s.readOnly || s.closed || s.isSubagent) {
    return deny(ACTION_GUARD_CODES.READ_ONLY, s.readOnlyReason || (s.isSubagent ? "子智能体视图仅支持只读查看" : "当前会话仅支持只读查看"));
  }
  return null;
}

/**
 * 校验发送、排队与运行中引导共用的提交前忙碌/附件/回执门禁，严格保持各动作既有的拦截顺序与错误码。
 *
 * @param {ActionGuardSnapshot} s
 * @param {{ includeSettingsSaving?: boolean, includeAttachmentsLoading?: boolean }} [options]
 * @returns {ActionGuardResult | null}
 */
function checkSubmissionBusyGuards(s, { includeSettingsSaving = false, includeAttachmentsLoading = false } = {}) {
  if (s.busySending) {
    return deny(ACTION_GUARD_CODES.BUSY, "正在发送中，请稍候");
  }
  if (s.busyStopping) {
    return deny(ACTION_GUARD_CODES.STOPPING, "正在停止当前任务，请稍候");
  }
  if (includeSettingsSaving && s.permissionsSaving) {
    return deny(ACTION_GUARD_CODES.PERMISSIONS_SAVING, "正在保存权限设置，请稍候");
  }
  if (includeSettingsSaving && s.fastSaving) {
    return deny(ACTION_GUARD_CODES.FAST_SAVING, "正在保存 Fast 设置，请稍候");
  }
  if (includeAttachmentsLoading && s.attachmentsLoading) {
    return deny(ACTION_GUARD_CODES.ATTACHMENTS_LOADING, "正在处理附件，请稍候");
  }
  if (s.pendingReceipt) {
    return deny(ACTION_GUARD_CODES.PENDING_RECEIPT, "请先核对上次提交回执");
  }
  return null;
}

/**
 * 内部版本：校验设置/提交定时发送权限。
 * 架构意图（UI-010 单源约束）：
 * 定时发送本质是服务端持久化的未来预约投递，不立即消耗当前额度、不抢占运行中轮次或现有队列；
 * 因此在「额度受限 + 存在排队消息 / 队列暂停 / 正在运行 / 正在压缩」等复合场景下必须始终可用，
 * 仅受能力开关、连接、只读/删除锁定、已有会话、目标模式互斥与活跃编辑态约束。
 *
 * @param {ActionGuardSnapshot} s
 * @returns {ActionGuardResult}
 */
function checkScheduleMessage(s) {
  if (!s.supportsScheduled) {
    return deny(ACTION_GUARD_CODES.SCHEDULED_UNSUPPORTED, "当前服务暂不支持定时发送");
  }
  const envBlocked = checkWritableEnvironment(s, { offlineReason: "连接中断，恢复连接后可设置定时发送" });
  if (envBlocked) return envBlocked;
  if (s.creating || !s.hasThread) {
    return deny(ACTION_GUARD_CODES.THREAD_REQUIRED, "定时发送仅支持已有会话");
  }
  if (s.goalMode) {
    return deny(ACTION_GUARD_CODES.GOAL_MODE_CONFLICT, "目标模式不支持定时发送，请先取消目标模式");
  }
  if (s.editingMessage || s.editingQueued || s.editingQueuedLoading) {
    return deny(ACTION_GUARD_CODES.EDITING, "请先完成消息或队列编辑");
  }
  if (s.busySending) {
    return deny(ACTION_GUARD_CODES.BUSY, "正在发送中，请稍候");
  }
  if (s.busyStopping) {
    return deny(ACTION_GUARD_CODES.STOPPING, "正在停止当前任务，请稍候");
  }
  if (s.requireDraftForSchedule && s.pendingReceipt) {
    return deny(ACTION_GUARD_CODES.PENDING_RECEIPT, "请先核对上次提交回执");
  }
  if (s.requireDraftForSchedule && s.attachmentsLoading) {
    return deny(ACTION_GUARD_CODES.ATTACHMENTS_LOADING, "正在处理附件，请稍候");
  }
  if (s.requireDraftForSchedule && !s.hasDraft) {
    return deny(ACTION_GUARD_CODES.EMPTY_DRAFT, "请输入消息、引用或添加附件");
  }
  if (s.scheduledAtMs !== null) {
    if (s.scheduledAtMs <= s.nowMs || s.scheduledAtMs > s.nowMs + SCHEDULE_MAX_WINDOW_MS) {
      return deny(ACTION_GUARD_CODES.INVALID_SCHEDULE_TIME, "请选择未来 24 小时内的时间");
    }
  }
  return ALLOWED_RESULT;
}

/**
 * 内部版本：校验运行中直接引导（steer）权限，与 OPT-003 5 类受限态保序对齐。
 *
 * @param {ActionGuardSnapshot} s
 * @returns {ActionGuardResult}
 */
function checkSteerRunningTurn(s) {
  const envBlocked = checkWritableEnvironment(s, { offlineReason: "连接中断，恢复连接后可引导当前任务" });
  if (envBlocked) return envBlocked;
  if (s.creating || !s.hasThread) {
    return deny(ACTION_GUARD_CODES.THREAD_REQUIRED, "仅已有执行中的会话支持运行中引导");
  }
  if (!s.running && !s.compacting) {
    return deny(ACTION_GUARD_CODES.NOT_RUNNING, "当前没有正在执行的任务");
  }
  if (!s.supportsSendMode) {
    return deny(ACTION_GUARD_CODES.STEER_UNSUPPORTED, "当前服务暂不支持运行中引导");
  }
  if (s.compacting) {
    return deny(ACTION_GUARD_CODES.COMPACTING, "压缩期间暂不支持引导，发送后会先加入排队");
  }
  if (s.backend === "claude" && !s.supportsQueue) {
    return deny(ACTION_GUARD_CODES.STEER_UNSUPPORTED, "当前 Claude 模式暂不支持运行中引导");
  }
  if (s.hasPendingRequests) {
    return deny(ACTION_GUARD_CODES.PENDING_REQUESTS, "等待回答或审批期间，发送后会先加入排队");
  }
  if (!s.supportsSteer) {
    return deny(
      ACTION_GUARD_CODES.STEER_UNSUPPORTED,
      s.backend === "antigravity" ? "当前 Antigravity 版本暂不支持运行中引导，发送后会先加入排队" : "当前会话暂不支持运行中引导",
    );
  }
  if (s.backend === "antigravity" && s.passiveActiveTurn) {
    return deny(ACTION_GUARD_CODES.PASSIVE_TURN, "当前处于异步续跑中，发送后会先加入排队");
  }
  if (s.quotaLimited) {
    return deny(ACTION_GUARD_CODES.QUOTA_LIMITED, "当前额度受限，暂无法直接引导当前任务");
  }
  if (s.goalMode) {
    return deny(ACTION_GUARD_CODES.GOAL_MODE_CONFLICT, "目标模式不支持直接引导当前任务");
  }
  if (s.scheduling) {
    return deny(ACTION_GUARD_CODES.SCHEDULE_MODE_CONFLICT, "定时发送消息不会立即引导当前任务");
  }
  if (s.editingMessage || s.editingQueued || s.editingQueuedLoading) {
    return deny(ACTION_GUARD_CODES.EDITING, "请先完成消息或队列编辑");
  }
  const busyBlocked = checkSubmissionBusyGuards(s);
  if (busyBlocked) return busyBlocked;
  if (s.requireDraftForSteer && !s.hasDraft) {
    return deny(ACTION_GUARD_CODES.EMPTY_DRAFT, "请输入要引导的内容");
  }
  return ALLOWED_RESULT;
}

/**
 * 内部版本：校验开启/提交目标模式（`/goal`）权限；存在未完成目标时统一拦截。
 *
 * @param {ActionGuardSnapshot} s
 * @returns {ActionGuardResult}
 */
function checkStartGoal(s) {
  if (s.isSubagent) {
    return deny(ACTION_GUARD_CODES.READ_ONLY, "子智能体视图仅支持只读查看");
  }
  if (s.isTemporarySideThread) {
    return deny(ACTION_GUARD_CODES.TEMPORARY_SIDE_UNSUPPORTED, "临时侧边会话不创建持续目标，请返回主会话设置");
  }
  if (!s.supportsGoal) {
    return deny(
      ACTION_GUARD_CODES.GOAL_UNSUPPORTED,
      s.backend === "claude"
        ? "当前 Claude 实例尚未确认原生目标能力"
        : s.backend === "antigravity"
          ? "当前 Antigravity 实例尚未确认原生目标能力"
          : "当前会话不支持目标模式",
    );
  }
  if (!s.instanceEnabled) {
    return deny(ACTION_GUARD_CODES.INSTANCE_DISABLED, "当前会话实例已在设置中停用");
  }
  if (!s.creating && !s.hasThread) {
    return deny(ACTION_GUARD_CODES.THREAD_NOT_LOADED, "请先打开会话或新建会话");
  }
  if (s.ownedElsewhere) {
    return deny(ACTION_GUARD_CODES.OWNED_ELSEWHERE, "当前会话已在另一个应用中打开");
  }
  if (s.readOnly || s.closed) {
    return deny(ACTION_GUARD_CODES.READ_ONLY, s.readOnlyReason || "当前会话仅支持只读查看");
  }
  if (s.deleting) {
    return deny(ACTION_GUARD_CODES.DELETING, "会话正在删除或已删除，请先核对删除结果");
  }
  if (s.editingMessage || s.editingQueued || s.editingQueuedLoading) {
    return deny(ACTION_GUARD_CODES.EDITING, "请先完成消息或队列编辑");
  }
  if (s.scheduling) {
    return deny(ACTION_GUARD_CODES.SCHEDULE_MODE_CONFLICT, "目标模式与定时发送不能同时使用，请先取消定时发送");
  }
  if (s.hasQuoteGoalConflict) {
    return deny(ACTION_GUARD_CODES.QUOTES_CONFLICT, "目标模式暂不支持附带引用，请先清空引用或取消目标模式");
  }
  if (!s.creating && s.hasUnfinishedGoal) {
    return deny(
      ACTION_GUARD_CODES.UNFINISHED_GOAL,
      s.backend === "antigravity" ? "当前轮次正在执行原生目标，请等待结束或先点击停止" : "此会话已有未完成目标，请通过上方目标栏编辑",
    );
  }
  if (!s.creating && s.compacting) {
    return deny(ACTION_GUARD_CODES.COMPACTING, "请等待上下文压缩完成后再设置目标");
  }
  if (!s.creating && s.backend === "antigravity" && s.running) {
    return deny(ACTION_GUARD_CODES.RUNNING_UNSUPPORTED, "请等待 Antigravity 结束当前执行后再创建目标");
  }
  if (!s.connected) {
    return deny(ACTION_GUARD_CODES.OFFLINE, "连接恢复后可创建目标");
  }
  if (s.busySending || s.busyStopping) {
    return deny(ACTION_GUARD_CODES.BUSY, "请等待当前提交完成");
  }
  if (s.pendingReceipt) {
    return deny(ACTION_GUARD_CODES.PENDING_RECEIPT, "请先核对上次提交回执，勿重复创建目标");
  }
  if (s.goalRecoveryUnknown) {
    return deny(ACTION_GUARD_CODES.GOAL_RECOVERY_UNKNOWN, "目标设置结果未知，请先查回执或在本机核对");
  }
  return ALLOWED_RESULT;
}

/**
 * 内部版本：校验将消息加入待发送队列权限。
 * 额度受限、运行中、压缩中及已有排队/暂停重试消息时，只要支持队列仍允许安全入队等待恢复。
 *
 * @param {ActionGuardSnapshot} s
 * @returns {ActionGuardResult}
 */
function checkQueueMessage(s) {
  if (!s.supportsQueue) {
    return deny(ACTION_GUARD_CODES.QUEUE_UNSUPPORTED, "当前会话暂不支持消息排队");
  }
  const envBlocked = checkWritableEnvironment(s, { offlineReason: "连接中断，恢复连接后可加入排队" });
  if (envBlocked) return envBlocked;
  if (s.creating || !s.hasThread) {
    return deny(ACTION_GUARD_CODES.THREAD_REQUIRED, "排队发送仅支持已加载的已有会话");
  }
  if (s.editingMessage) {
    return deny(ACTION_GUARD_CODES.EDITING_MESSAGE, "请先完成消息编辑");
  }
  if (s.editingQueuedLoading) {
    return deny(ACTION_GUARD_CODES.QUEUE_EDIT_LOADING, "正在加载队列消息，请稍候");
  }
  if (s.goalMode) {
    return deny(ACTION_GUARD_CODES.GOAL_MODE_CONFLICT, "目标模式暂不支持加入消息队列，请先取消目标模式");
  }
  if (s.scheduling) {
    return deny(ACTION_GUARD_CODES.SCHEDULE_MODE_CONFLICT, "定时发送消息不会立即进入普通队列");
  }
  const busyBlocked = checkSubmissionBusyGuards(s, { includeAttachmentsLoading: true });
  if (busyBlocked) return busyBlocked;
  if (!s.hasDraft) {
    return deny(ACTION_GUARD_CODES.EMPTY_DRAFT, "请输入消息、引用或添加附件");
  }
  return ALLOWED_RESULT;
}

/**
 * 内部版本：校验主发送动作权限。
 * - 若当前处于定时发送态（scheduling），委托给定时提交门禁（不受额度受限/运行中/排队阻塞）；
 * - 若当前处于目标模式（goalMode），联动 checkStartGoal（拦截未完成目标等）；
 * - 普通即时发送在额度受限时明确返回 quota_limited，避免与排队/定时发送语义混淆。
 *
 * @param {ActionGuardSnapshot} s
 * @returns {ActionGuardResult}
 */
function checkSendMessage(s) {
  const envBlocked = checkWritableEnvironment(s, { offlineReason: "连接中断，恢复连接后可发送" });
  if (envBlocked) return envBlocked;
  if (!s.creating && !s.hasThread) {
    return deny(ACTION_GUARD_CODES.THREAD_NOT_LOADED, "请先打开会话或等待会话加载完成");
  }
  if (s.editingMessage) {
    return deny(ACTION_GUARD_CODES.EDITING_MESSAGE, "请先完成消息编辑");
  }
  if (s.editingQueuedLoading) {
    return deny(ACTION_GUARD_CODES.QUEUE_EDIT_LOADING, "正在加载队列消息，请稍候");
  }
  if (s.editingQueued) {
    return deny(ACTION_GUARD_CODES.EDITING, "请先完成消息或队列编辑");
  }
  const busyBlocked = checkSubmissionBusyGuards(s, { includeSettingsSaving: true, includeAttachmentsLoading: true });
  if (busyBlocked) return busyBlocked;
  if (s.backend === "claude" && !s.claudeModelsReady) {
    return deny(ACTION_GUARD_CODES.CLAUDE_MODELS_LOADING, "正在读取 Claude 模型目录，请稍候");
  }
  if (s.hasQuoteGoalConflict) {
    return deny(ACTION_GUARD_CODES.QUOTES_CONFLICT, "目标模式暂不支持附带引用，请先清空引用或取消目标模式");
  }
  if (!s.hasDraft) {
    return deny(ACTION_GUARD_CODES.EMPTY_DRAFT, s.goalMode ? "请描述目标或添加附件" : "请输入消息、引用或添加附件");
  }
  if (s.scheduling) {
    return checkScheduleMessage(/** @type {ActionGuardSnapshot} */ ({ ...s, requireDraftForSchedule: true }));
  }
  if (s.goalMode) {
    const goalResult = checkStartGoal(s);
    if (!goalResult.allowed) return goalResult;
  }
  if (s.quotaLimited) {
    return deny(
      ACTION_GUARD_CODES.QUOTA_LIMITED,
      s.supportsScheduled ? "当前额度受限，暂无法立即发送，可加入排队或设置定时发送" : "当前额度受限，暂无法立即发送",
    );
  }
  if (!s.creating && (s.running || s.compacting)) {
    if (!s.supportsQueue && !checkSteerRunningTurn(s).allowed) {
      return deny(ACTION_GUARD_CODES.RUNNING_UNSUPPORTED, "当前会话仍在执行，请等待完成或停止后再发送");
    }
  }
  return ALLOWED_RESULT;
}

/**
 * 内部版本：校验停止当前执行/压缩任务权限。
 * 即使实例被停用、额度受限或草稿为空，只要任务正在运行且会话可写在线，均允许停止。
 *
 * @param {ActionGuardSnapshot} s
 * @returns {ActionGuardResult}
 */
function checkStopTurn(s) {
  const envBlocked = checkWritableEnvironment(s, {
    checkInstanceEnabled: false,
    offlineReason: "连接中断，恢复连接后可停止任务",
  });
  if (envBlocked) return envBlocked;
  if (s.creating || !s.hasThread) {
    return deny(ACTION_GUARD_CODES.THREAD_REQUIRED, "当前没有可停止的会话");
  }
  if (s.busyStopping) {
    return deny(ACTION_GUARD_CODES.STOPPING, "正在停止当前任务，请稍候");
  }
  if (s.busySending) {
    return deny(ACTION_GUARD_CODES.BUSY, "当前提交正在进行，请稍候");
  }
  if (!s.running && !s.compacting) {
    return deny(ACTION_GUARD_CODES.NOT_RUNNING, "当前没有正在执行的任务");
  }
  return ALLOWED_RESULT;
}

/**
 * 内部版本：校验编辑末条已发送用户消息权限。
 *
 * @param {ActionGuardSnapshot} s
 * @returns {ActionGuardResult}
 */
function checkEditLastMessage(s) {
  if (!s.supportsEdit) {
    return deny(ACTION_GUARD_CODES.EDIT_UNSUPPORTED, "当前会话暂不支持编辑已发送消息");
  }
  if (s.isSideThread || s.isTemporarySideThread || s.isSubagent) {
    return deny(ACTION_GUARD_CODES.SIDE_THREAD_UNSUPPORTED, "侧边会话与子智能体不支持编辑已发送历史消息");
  }
  const envBlocked = checkWritableEnvironment(s, { offlineReason: "连接中断，恢复连接后可编辑消息" });
  if (envBlocked) return envBlocked;
  if (s.creating || !s.hasThread) {
    return deny(ACTION_GUARD_CODES.THREAD_REQUIRED, "当前没有可编辑的会话");
  }
  if (!s.isLastUserMessageEditable) {
    return deny(ACTION_GUARD_CODES.NOT_EDITABLE, "当前没有可编辑的末条用户消息");
  }
  if (s.running || s.compacting) {
    return deny(ACTION_GUARD_CODES.TURN_IN_PROGRESS, "当前会话正在执行或压缩，请等待结束后再编辑");
  }
  if (s.hasPendingRequests) {
    return deny(ACTION_GUARD_CODES.PENDING_REQUESTS, "存在待处理的审批或提问，请先处理后再编辑");
  }
  if (s.editingMessage || s.editingQueued || s.editingQueuedLoading) {
    return deny(ACTION_GUARD_CODES.EDITING, "当前已在编辑消息或队列内容");
  }
  if (s.busySending || s.busyStopping || s.pendingReceipt) {
    return deny(ACTION_GUARD_CODES.BUSY, "请等待当前操作完成后再编辑");
  }
  return ALLOWED_RESULT;
}

/**
 * 内部版本：校验分支到新聊天 / 回溯权限。
 *
 * @param {ActionGuardSnapshot} s
 * @returns {ActionGuardResult}
 */
function checkForkOrRewind(s) {
  if (s.backend === "claude") {
    return deny(ACTION_GUARD_CODES.FORK_UNSUPPORTED, "当前 Claude 会话不支持分支到新聊天");
  }
  if (s.isSideThread || s.isTemporarySideThread || s.isSubagent) {
    return deny(ACTION_GUARD_CODES.SIDE_THREAD_UNSUPPORTED, "侧边会话与子智能体不支持分支到新聊天");
  }
  if (!s.supportsFork) {
    return deny(ACTION_GUARD_CODES.FORK_UNSUPPORTED, "当前会话暂不支持分支或回溯");
  }
  const envBlocked = checkWritableEnvironment(s, { offlineReason: "连接中断，恢复连接后可创建分支" });
  if (envBlocked) return envBlocked;
  if (s.creating || !s.hasThread) {
    return deny(ACTION_GUARD_CODES.THREAD_REQUIRED, "仅已有会话支持分支到新聊天");
  }
  if (!s.hasForkTarget) {
    return deny(ACTION_GUARD_CODES.FORK_TARGET_MISSING, "当前消息尚未具备可分支的轮次信息");
  }
  if (s.running || s.compacting) {
    return deny(ACTION_GUARD_CODES.TURN_IN_PROGRESS, "请等待当前执行或压缩完成后再分支");
  }
  if (s.hasPendingRequests) {
    return deny(ACTION_GUARD_CODES.PENDING_REQUESTS, "存在待处理的审批或提问，请先处理后再分支");
  }
  if (s.editingMessage || s.editingQueued || s.editingQueuedLoading) {
    return deny(ACTION_GUARD_CODES.EDITING, "请先完成消息或队列编辑");
  }
  if (s.busySending || s.busyStopping || s.pendingReceipt) {
    return deny(ACTION_GUARD_CODES.BUSY, "请等待当前操作完成后再分支");
  }
  return ALLOWED_RESULT;
}

/**
 * 判定当前是否允许发送消息。
 *
 * @param {ActionGuardInput | ActionGuardSnapshot | null | undefined} snapshot
 * @returns {ActionGuardResult}
 */
export function canSendMessage(snapshot) {
  return checkSendMessage(normalizeActionGuardSnapshot(snapshot));
}

/**
 * 判定当前是否允许将消息加入待发送队列。
 *
 * @param {ActionGuardInput | ActionGuardSnapshot | null | undefined} snapshot
 * @returns {ActionGuardResult}
 */
export function canQueueMessage(snapshot) {
  return checkQueueMessage(normalizeActionGuardSnapshot(snapshot));
}

/**
 * 判定当前是否允许设置或提交定时发送。
 *
 * @param {ActionGuardInput | ActionGuardSnapshot | null | undefined} snapshot
 * @returns {ActionGuardResult}
 */
export function canScheduleMessage(snapshot) {
  return checkScheduleMessage(normalizeActionGuardSnapshot(snapshot));
}

/**
 * 判定当前是否允许在运行中直接引导（steer）当前轮次。
 *
 * @param {ActionGuardInput | ActionGuardSnapshot | null | undefined} snapshot
 * @returns {ActionGuardResult}
 */
export function canSteerRunningTurn(snapshot) {
  return checkSteerRunningTurn(normalizeActionGuardSnapshot(snapshot));
}

/**
 * 判定当前是否允许停止正在执行的轮次或上下文压缩。
 *
 * @param {ActionGuardInput | ActionGuardSnapshot | null | undefined} snapshot
 * @returns {ActionGuardResult}
 */
export function canStopTurn(snapshot) {
  return checkStopTurn(normalizeActionGuardSnapshot(snapshot));
}

/**
 * 判定当前是否允许编辑最后一条已发送的用户消息。
 *
 * @param {ActionGuardInput | ActionGuardSnapshot | null | undefined} snapshot
 * @returns {ActionGuardResult}
 */
export function canEditLastMessage(snapshot) {
  return checkEditLastMessage(normalizeActionGuardSnapshot(snapshot));
}

/**
 * 判定当前是否允许开启或提交目标模式（`/goal`）。
 *
 * @param {ActionGuardInput | ActionGuardSnapshot | null | undefined} snapshot
 * @returns {ActionGuardResult}
 */
export function canStartGoal(snapshot) {
  return checkStartGoal(normalizeActionGuardSnapshot(snapshot));
}

/**
 * 判定当前是否允许分支到新聊天或执行回溯。
 *
 * @param {ActionGuardInput | ActionGuardSnapshot | null | undefined} snapshot
 * @returns {ActionGuardResult}
 */
export function canForkOrRewind(snapshot) {
  return checkForkOrRewind(normalizeActionGuardSnapshot(snapshot));
}

/**
 * 一次性评估输入区与消息操作所需的全部门禁状态，供发送区、定时弹窗、编辑态与快捷菜单共享同一份计算快照。
 *
 * @param {ActionGuardInput | ActionGuardSnapshot | null | undefined} snapshot
 * @returns {ComposerGuardEvaluation}
 */
export function evaluateComposerGuards(snapshot) {
  const normalized = normalizeActionGuardSnapshot(snapshot);
  return Object.freeze({
    snapshot: normalized,
    send: checkSendMessage(normalized),
    queue: checkQueueMessage(normalized),
    schedule: checkScheduleMessage(normalized),
    steer: checkSteerRunningTurn(normalized),
    stop: checkStopTurn(normalized),
    editLastMessage: checkEditLastMessage(normalized),
    startGoal: checkStartGoal(normalized),
    forkOrRewind: checkForkOrRewind(normalized),
  });
}

/**
 * 视图层输入区发送按钮禁用态（blockedBy）唯一裁决入口（ARCH-003）：
 * 将原散落在 composer-view-model.js 的手写禁用判定链收口至 core/action-guards.js，
 * 与 canSendMessage / canStopTurn 保持严格同源，同时保留既有的 blockedBy 诊断枚举值与优先级。
 *
 * @typedef {Object} ComposerBlockedStateOptions
 * @property {"send" | "stop" | "sending"} [action]
 * @property {string} [compactionBlockedState]
 * @property {boolean} [unsupportedImages]
 * @property {boolean} [unsupportedFiles]
 * @property {boolean} [unsupportedProjectless]
 * @property {boolean} [goalBlocked]
 * @property {boolean} [allowQueuedEditSubmit]
 *
 * @typedef {Object} ComposerBlockedStateResult
 * @property {string} blockedBy
 * @property {boolean} disabled
 * @property {ActionGuardResult} guard
 * @property {ActionGuardSnapshot} snapshot
 *
 * @param {ActionGuardInput | ActionGuardSnapshot | null | undefined} input
 * @param {ComposerBlockedStateOptions} [options]
 * @returns {ComposerBlockedStateResult}
 */
export function resolveComposerBlockedState(input, options = {}) {
  const s = normalizeActionGuardSnapshot(input);
  const action = options?.action === "stop" || options?.action === "sending" ? options.action : "send";
  const isStopAction = action === "stop";
  const compactionBlockedState = typeof options?.compactionBlockedState === "string" ? options.compactionBlockedState : "";
  const unsupportedImages = options?.unsupportedImages === true;
  const unsupportedFiles = options?.unsupportedFiles === true;
  const unsupportedProjectless = options?.unsupportedProjectless === true;
  const goalBlocked = options?.goalBlocked === true;
  const allowQueuedEditSubmit = options?.allowQueuedEditSubmit === true;

  const evalSnapshot =
    allowQueuedEditSubmit && s.editingQueued && !s.editingQueuedLoading
      ? /** @type {ActionGuardSnapshot} */ ({
          ...s,
          editingQueued: false,
          goalMode: false,
          scheduling: false,
          scheduledAtMs: null,
          running: false,
          compacting: false,
          quotaLimited: false,
        })
      : !isStopAction && !compactionBlockedState && !s.goalMode && s.compacting
        ? // 非停止/非目标场景下，压缩是否阻塞发送已由上层 compactionQueueSendReason -> compactionBlockedState 权威裁决；
          // 当 compactionBlockedState 为空时不应再由 checkSendMessage 因 compacting 误报 running_unsupported。
          /** @type {ActionGuardSnapshot} */ ({ ...s, compacting: false })
        : s;
  const guard = isStopAction ? checkStopTurn(s) : checkSendMessage(evalSnapshot);

  let blockedBy = "ready";
  if (!isStopAction && !s.instanceEnabled) {
    blockedBy = "backend-disabled";
  } else if (s.editingMessage) {
    blockedBy = "message-edit";
  } else if (s.editingQueuedLoading) {
    blockedBy = "queue-edit-loading";
  } else if (s.deleting) {
    blockedBy = "delete";
  } else if (s.busySending) {
    blockedBy = "busy";
  } else if (s.busyStopping) {
    blockedBy = "stopping";
  } else if (!isStopAction && s.permissionsSaving) {
    blockedBy = "permissions-saving";
  } else if (!isStopAction && s.fastSaving) {
    blockedBy = "fast-saving";
  } else if (!isStopAction && !s.scheduling && compactionBlockedState) {
    blockedBy = compactionBlockedState;
  } else if (!s.connected) {
    blockedBy = "offline";
  } else if (!isStopAction && !s.scheduling && s.backend === "claude" && !s.supportsQueue && s.running) {
    blockedBy = "claude-running";
  } else if (!isStopAction && s.backend === "claude" && !s.claudeModelsReady) {
    blockedBy = "claude-models";
  } else if (s.readOnly || s.closed || s.ownedElsewhere || s.isSubagent) {
    blockedBy = "read-only";
  } else if (unsupportedImages) {
    blockedBy = "images-unsupported";
  } else if (unsupportedFiles) {
    blockedBy = "files-unsupported";
  } else if (unsupportedProjectless) {
    blockedBy = "project-required";
  } else if (goalBlocked) {
    blockedBy = "goal";
  } else if (!isStopAction && s.hasQuoteGoalConflict) {
    blockedBy = "quotes-conflict";
  } else if (s.attachmentsLoading) {
    blockedBy = "images-loading";
  } else if (!isStopAction && s.pendingReceipt) {
    blockedBy = "pending-receipt";
  } else if (!isStopAction && !s.hasDraft) {
    blockedBy = "empty";
  } else if (!s.creating && !s.hasThread) {
    blockedBy = "thread-not-loaded";
  } else if (!guard.allowed) {
    switch (guard.code) {
      case ACTION_GUARD_CODES.QUOTA_LIMITED:
        blockedBy = "quota-limited";
        break;
      case ACTION_GUARD_CODES.EDITING:
        blockedBy = "editing";
        break;
      case ACTION_GUARD_CODES.CLAUDE_MODELS_LOADING:
        blockedBy = "claude-models";
        break;
      case ACTION_GUARD_CODES.RUNNING_UNSUPPORTED:
        blockedBy = "claude-running";
        break;
      case ACTION_GUARD_CODES.OFFLINE:
        blockedBy = "offline";
        break;
      case ACTION_GUARD_CODES.READ_ONLY:
      case ACTION_GUARD_CODES.OWNED_ELSEWHERE:
        blockedBy = "read-only";
        break;
      case ACTION_GUARD_CODES.DELETING:
        blockedBy = "delete";
        break;
      case ACTION_GUARD_CODES.THREAD_NOT_LOADED:
      case ACTION_GUARD_CODES.THREAD_REQUIRED:
        blockedBy = "thread-not-loaded";
        break;
      default:
        blockedBy = guard.code;
        break;
    }
  }

  return Object.freeze({
    blockedBy,
    disabled: blockedBy !== "ready",
    guard,
    snapshot: s,
  });
}
