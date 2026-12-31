import {
  ACTION_GUARD_CODES,
  buildComposerGuardSnapshot,
  canSendMessage,
  resolveComposerBlockedState,
} from "../../../../../assets/harness/core/action-guards.js";
import { validateAntigravityGoalDraft } from "../runtime/composerController";
import type { SendDisposition } from "./conversationModel";
import type { PromptComposerProps } from "./promptComposerTypes";

export interface PromptComposerSendControlsInput {
  readonly isDisabled: boolean;
  readonly isPromptDisabled: boolean;
  readonly sending: boolean;
  readonly showStopButton: boolean;
  readonly hasSubmittableContent: boolean;
  readonly isSteerAction?: boolean;
  readonly sendDisposition?: SendDisposition;
  readonly sendStatusText?: string;
  readonly quoteConflictReason?: string;
  readonly compacting?: boolean;
  readonly compactionQueueSendSupported?: boolean;
  readonly goalMode?: boolean;
  readonly goalAllowed?: boolean;
  readonly goalReason?: string;
  readonly scheduledAtMs?: number | null;
  readonly supportsScheduled?: boolean;
  readonly fastSaving?: boolean;
  readonly permissionsSaving?: boolean;
  readonly blockedBy?: string;
  readonly quotaLimited?: boolean;
  readonly quotaLimitedReason?: string;
  readonly editingMessage?: boolean;
  readonly editingQueued?: boolean;
  readonly queuedEditState?: "starting" | "editing" | "" | null;
  readonly activeEditId?: string | null;
  readonly pendingEditRequest?: { readonly action?: string; readonly threadId?: string | null; readonly editId?: string | null } | null;
  readonly unsupportedImages?: boolean;
  readonly unsupportedFiles?: boolean;
  readonly unsupportedProjectless?: boolean;
  readonly compactionBlockedState?: string;
  readonly readOnly?: boolean;
  readonly connected?: boolean;
  readonly deleting?: boolean;
  readonly instanceDisabled?: boolean;
  readonly pendingReceipt?: boolean;
  readonly attachmentsLoading?: boolean;
}

export interface PromptComposerSendControls {
  readonly queuedEditState: "" | "starting" | "editing";
  readonly primaryButtonAction: "sending" | "stop" | "send";
  readonly sendDisabled: boolean;
  readonly promptDisabled: boolean;
  readonly attachmentsLocked: boolean;
  readonly showSendingSpinner: boolean;
  readonly effectiveSendStatusText: string;
  readonly blockedBy: string;
  readonly sendTitleOverride: string;
}

export interface PromptComposerPreSubmitGuardInput {
  readonly backend: PromptComposerProps["backend"];
  readonly text: string;
  readonly skills?: PromptComposerProps["skills"];
  readonly fileMentions?: PromptComposerProps["fileMentions"];
  readonly inlineQuotes?: PromptComposerProps["inlineQuotes"];
  readonly goalMode?: boolean;
  readonly goalAllowed?: boolean;
  readonly goalReason?: string;
  readonly scheduledAtMs?: number | null;
  readonly supportsScheduled?: boolean;
  readonly quoteConflictReason?: string;
  readonly fastSaving?: boolean;
  readonly permissionsSaving?: boolean;
  readonly quotaLimited?: boolean;
  readonly quotaLimitedReason?: string;
  readonly editingMessage?: boolean;
  readonly editingQueued?: boolean;
  readonly hasSubmittableContent?: boolean;
  readonly unsupportedImages?: boolean;
  readonly unsupportedFiles?: boolean;
  readonly unsupportedProjectless?: boolean;
  readonly readOnly?: boolean;
  readonly connected?: boolean;
  readonly deleting?: boolean;
  readonly instanceDisabled?: boolean;
  readonly pendingReceipt?: boolean;
  readonly attachmentsLoading?: boolean;
}

export interface PromptComposerPreSubmitGuardResult {
  readonly allowed: boolean;
  readonly code:
    | ""
    | "empty"
    | "fast-saving"
    | "permissions-saving"
    | "quotes-conflict"
    | "goal"
    | "agy-goal-control"
    | "quota-limited"
    | "message-edit"
    | "images-unsupported"
    | "files-unsupported"
    | "project-required"
    | "guard-blocked";
  readonly reason: string;
  readonly isError: boolean;
}

// 按 6072e9be6 恢复（LP-0081 / LP-0131 / LP-0536 / LP-0061 / LP-0087 / LP-0405）：旧位置 assets/harness/features/composer/session-send-controller.js:233-286,1520-1527,1693-1700 & core/action-guards.js:935
// 统一点击发送与发送快捷键的前置提交校验，经 core/action-guards.js::canSendMessage 单源校验编辑态冲突、fast/permissions 保存中、额度受限、附件/目标能力与 AGY Skill+/goal 序列化。
export function evaluatePromptComposerPreSubmitGuard(input: PromptComposerPreSubmitGuardInput): PromptComposerPreSubmitGuardResult {
  if (input.editingQueued === true && input.hasSubmittableContent === false) {
    return { allowed: false, code: "empty", reason: "消息内容不能为空", isError: true };
  }
  if (input.fastSaving === true) {
    return { allowed: false, code: "fast-saving", reason: "正在保存 Fast 设置，请稍后再发送", isError: false };
  }
  if (input.permissionsSaving === true) {
    return { allowed: false, code: "permissions-saving", reason: "正在保存权限，请稍后发送", isError: false };
  }
  if (input.unsupportedImages === true) {
    return {
      allowed: false,
      code: "images-unsupported",
      reason: input.editingQueued
        ? "当前运行的服务尚不支持编辑队列图片，修改已保留，请更新程序后再发送。"
        : "当前运行的服务尚不支持图片发送，请更新程序后再发送。",
      isError: true,
    };
  }
  if (input.unsupportedFiles === true) {
    return { allowed: false, code: "files-unsupported", reason: "当前远程服务尚不支持文件和文件夹发送，请更新服务；附件已保留。", isError: true };
  }
  if (input.unsupportedProjectless === true) {
    return { allowed: false, code: "project-required", reason: "当前服务版本尚不支持无项目会话，请先更新程序或选择已有项目", isError: true };
  }
  const validScheduledAt =
    typeof input.scheduledAtMs === "number" && Number.isFinite(input.scheduledAtMs) && input.scheduledAtMs > 0 ? input.scheduledAtMs : null;
  const isScheduled = validScheduledAt !== null;
  const resolvedSupportsScheduled = input.supportsScheduled !== undefined ? input.supportsScheduled === true : isScheduled;
  const guardSnapshot = buildComposerGuardSnapshot({
    connected: input.connected !== false,
    readOnly: input.readOnly === true,
    deleting: input.deleting === true,
    creating: false,
    hasThread: true,
    backend: input.backend,
    scheduling: isScheduled,
    scheduledAtMs: validScheduledAt,
    supportsScheduled: resolvedSupportsScheduled,
    editingMessage: input.editingMessage === true,
    editingQueued: false,
    hasDraft: input.hasSubmittableContent !== false,
    hasQuoteGoalConflict: Boolean(input.quoteConflictReason),
    quotaLimited: input.editingQueued !== true && !isScheduled && input.quotaLimited === true,
    pendingReceipt: input.pendingReceipt === true,
    attachmentsLoading: input.attachmentsLoading === true,
    fastSaving: false,
    permissionsSaving: false,
  });
  const sendGuard = canSendMessage(guardSnapshot);
  if (!sendGuard.allowed) {
    if (sendGuard.code === ACTION_GUARD_CODES.EDITING_MESSAGE) {
      return { allowed: false, code: "message-edit", reason: sendGuard.reason || "请先完成消息编辑", isError: true };
    }
    if (sendGuard.code === ACTION_GUARD_CODES.QUOTA_LIMITED) {
      return { allowed: false, code: "quota-limited", reason: input.quotaLimitedReason || sendGuard.reason || "当前额度受限，暂无法立即发送", isError: true };
    }
    if (sendGuard.code === ACTION_GUARD_CODES.QUOTES_CONFLICT) {
      return { allowed: false, code: "quotes-conflict", reason: input.quoteConflictReason || sendGuard.reason, isError: true };
    }
    return { allowed: false, code: "guard-blocked", reason: sendGuard.reason || "当前暂无法发送消息", isError: true };
  }
  if (input.goalMode === true && (input.goalAllowed === false || Boolean(input.goalReason))) {
    return { allowed: false, code: "goal", reason: input.goalReason || "当前会话不支持目标模式", isError: true };
  }
  if (input.backend === "antigravity") {
    const agyGoalErr = validateAntigravityGoalDraft(
      {
        text: input.text,
        skills: input.skills,
        fileMentions: input.fileMentions,
        inlineQuotes: input.inlineQuotes,
        goalMode: input.goalMode === true,
      },
      input.backend,
    );
    if (agyGoalErr) {
      return { allowed: false, code: "agy-goal-control", reason: agyGoalErr, isError: true };
    }
  }
  return { allowed: true, code: "", reason: "", isError: false };
}

// 按 6072e9be6 恢复（LP-0064 / LP-0081 / LP-0536 / LP-0061 / LP-0405）：旧位置 assets/harness/features/composer/composer-view-model.js:265-290,350-363,398-422,560-605,700,764 & core/action-guards.js:1054
// 用户要求压缩期间队列编辑与普通草稿一样可修改和发送，不能联动锁住输入框、附件或发送按钮。（LP-0064 按 6072e9be6 恢复）
// 主按钮 data-action 统一对齐旧版三态 "sending" | "stop" | "send"；集中经 core/action-guards.js::resolveComposerBlockedState 裁决发送/停止禁用态与 blockedBy，
// 覆盖取回 starting、非当前编辑态、编辑消息冲突、队列图片不支持、fast/permissions 保存中、quota-limited 与已有目标 /goal 阻断。
export function resolvePromptComposerSendControls(input: PromptComposerSendControlsInput): PromptComposerSendControls {
  const queuedEditState: "" | "starting" | "editing" =
    input.queuedEditState === "starting" ? "starting" : input.queuedEditState === "editing" || input.editingQueued === true ? "editing" : "";
  const isStartingQueuedEdit = queuedEditState === "starting";
  const isOtherEditPending = Boolean(input.pendingEditRequest?.editId && input.activeEditId && input.pendingEditRequest.editId !== input.activeEditId);
  const showSendingSpinner = Boolean(input.sending && !isStartingQueuedEdit && !isOtherEditPending);
  const effectiveSendStatusText = isStartingQueuedEdit || isOtherEditPending ? "" : (input.sendStatusText ?? "");
  const primaryButtonAction: "sending" | "stop" | "send" = showSendingSpinner
    ? "sending"
    : isStartingQueuedEdit
      ? "send"
      : input.showStopButton
        ? "stop"
        : "send";
  const validScheduledAt =
    typeof input.scheduledAtMs === "number" && Number.isFinite(input.scheduledAtMs) && input.scheduledAtMs > 0 ? input.scheduledAtMs : null;
  const isScheduled = validScheduledAt !== null;
  const resolvedSupportsScheduled = input.supportsScheduled !== undefined ? input.supportsScheduled === true : isScheduled;
  // 定时发送/定时压缩只由 Harness 保存计划任务，不立即触发当前轮次发送或压缩，不受进行中的压缩或当前额度上限阻塞。
  const compactionSendBlocked = Boolean(
    input.compacting && !isScheduled && !input.editingQueued && !input.goalMode && !input.showStopButton && input.compactionQueueSendSupported === false,
  );
  const compactionBlockedState = isScheduled ? "" : input.compactionBlockedState || (compactionSendBlocked ? "compaction-unsupported" : "");
  const quoteConflictBlocked = Boolean(input.quoteConflictReason && !input.showStopButton);
  const goalBlocked = Boolean(input.goalMode && (Boolean(input.goalReason) || (input.goalAllowed === false && !quoteConflictBlocked)) && !input.showStopButton);
  const quotaLimitedNow = Boolean((input.quotaLimited === true || input.blockedBy === "quota-limited") && !input.editingQueued && !isScheduled);
  const blockedState = resolveComposerBlockedState(
    buildComposerGuardSnapshot({
      connected: input.connected !== false,
      instanceEnabled: input.instanceDisabled !== true,
      readOnly: input.readOnly === true,
      deleting: input.deleting === true,
      creating: false,
      hasThread: true,
      running: Boolean(input.showStopButton),
      compacting: Boolean(input.compacting),
      goalMode: input.goalMode === true,
      scheduling: isScheduled,
      scheduledAtMs: validScheduledAt,
      supportsScheduled: resolvedSupportsScheduled,
      busySending: Boolean(input.sending),
      editingMessage: input.editingMessage === true,
      editingQueued: queuedEditState === "editing",
      editingQueuedLoading: isStartingQueuedEdit,
      hasDraft: Boolean(input.hasSubmittableContent),
      hasQuoteGoalConflict: quoteConflictBlocked,
      pendingReceipt: input.pendingReceipt === true,
      attachmentsLoading: input.attachmentsLoading === true,
      permissionsSaving: input.permissionsSaving === true,
      fastSaving: input.fastSaving === true,
      quotaLimited: quotaLimitedNow,
    }),
    {
      action: primaryButtonAction,
      compactionBlockedState,
      unsupportedImages: input.unsupportedImages === true || input.blockedBy === "images-unsupported",
      unsupportedFiles: input.unsupportedFiles === true || input.blockedBy === "files-unsupported",
      unsupportedProjectless: input.unsupportedProjectless === true || input.blockedBy === "project-required",
      goalBlocked,
      allowQueuedEditSubmit: queuedEditState === "editing",
    },
  );
  const guardBlockedBy = blockedState.blockedBy === "ready" ? "" : blockedState.blockedBy;
  const blockedBy =
    !input.showStopButton && input.blockedBy && input.blockedBy !== "ready" && !guardBlockedBy
      ? input.blockedBy
      : guardBlockedBy || (!input.showStopButton && input.blockedBy && input.blockedBy !== "ready" ? input.blockedBy : "");
  const sendTitleOverride =
    blockedBy === "quotes-conflict"
      ? (input.quoteConflictReason ?? "")
      : blockedBy === "goal" || (input.goalMode && Boolean(input.goalReason) && blockedBy === "compacting")
        ? input.goalReason || "当前会话不支持目标模式"
        : blockedBy === "permissions-saving"
          ? "正在保存权限，请稍后发送"
          : blockedBy === "fast-saving"
            ? "正在保存 Fast 设置，请稍后再发送"
            : blockedBy === "quota-limited"
              ? input.quotaLimitedReason || blockedState.guard.reason || "当前额度受限，暂无法立即发送"
              : blockedBy === "message-edit"
                ? "请先完成消息编辑"
                : "";
  const sendDisabled = Boolean(
    input.isDisabled ||
      isStartingQueuedEdit ||
      (input.showStopButton ? blockedState.disabled && blockedBy !== "quota-limited" : blockedState.disabled || compactionSendBlocked),
  );
  return {
    queuedEditState,
    primaryButtonAction,
    sendDisabled,
    promptDisabled: Boolean(input.isPromptDisabled || isStartingQueuedEdit),
    attachmentsLocked: isStartingQueuedEdit,
    showSendingSpinner,
    effectiveSendStatusText,
    blockedBy,
    sendTitleOverride,
  };
}
