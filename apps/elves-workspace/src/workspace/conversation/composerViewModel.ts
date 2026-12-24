// 按 6072e9be6 恢复（LP-0479 / LP-0481 / LP-0483 / LP-0484）：旧位置 assets/harness/features/composer/composer-view-model.js:213-725
// 统一推导目标与引用互斥、localFileInput 与 8 种附件/队列原图限制文案、压缩期输入/附件/引用禁用边界、4 态发送状态文案、
// 主操作按钮（aria-label / title / iconKind）、动态 placeholder（含 dynamicSidePlaceholder 与后台任务前缀）
// 以及模型按钮展示（模型名 / 加载中 / 不可用 / 待确认状态 / 思考深度 / 原生确认后生效 title）。

import {
  buildComposerGuardSnapshot,
  canEditLastMessage,
  canForkOrRewind,
  canQueueMessage,
  canSendMessage,
  canStartGoal,
  canSteerRunningTurn,
  canStopTurn,
  evaluateComposerGuards,
  resolveComposerBlockedState,
} from "../../../../../assets/harness/core/action-guards.js";
import { formatSendShortcutLabels, resolveEffectiveSessionSendMode, resolveTypedGoalPrefix } from "../../protocol/composer/composer-rules";
import { composerPrompt } from "../../protocol/composer/prompt-serializer";
import { queuedEditHasOriginalImages } from "../../protocol/composer/send-state";
import { antigravityUnsupportedGoalControl } from "../../protocol/goal/state";
import { isGoalSlashPrompt } from "./composerFileMentions";
import {
  type ComposerEditingQueuedRecord,
  type ComposerOffsetItem,
  type DeriveComposerSnapshotInput,
  type DerivedComposerSnapshot,
  deriveComposerModelView,
  detectTouchShortcutEnvironment,
  hasActiveThreadBackgroundTasks,
  resolveBackendSessionCapability,
  resolveComposerPrimaryAction,
  resolveComposerUiCopy,
  resolveModelButtonDisabled,
  resolveThreadQueueCapability,
  shiftOffsetItems,
} from "./composerViewModelHelpers";
import { localInputBridge } from "./localInputsBridge";
import type { PromptComposerProps } from "./promptComposerTypes";

export type {
  ComposerEditingQueuedRecord,
  ComposerModelViewSnapshot,
  ComposerOffsetItem,
  ComposerPendingNativeSetting,
  DeriveComposerSnapshotInput,
  DerivedComposerSnapshot,
  NormalizedComposerModelEntry,
} from "./composerViewModelHelpers";
export {
  convertAddMenuItemsToFullTitles,
  deriveComposerModelView,
  detectTouchShortcutEnvironment,
  findComposerModelEntry,
  isElevatedPermissionMode,
  normalizeComposerModelEntries,
  normalizeDisplayPermissionMode,
  resolveBackendSessionCapability,
  resolveComposerPrimaryAction,
  resolveModelButtonDisabled,
  resolveModelEntryId,
  resolveNativeChangeStateLabel,
  resolvePermissionMenuDefinitions,
  resolveThreadQueueCapability,
  shiftOffsetItems,
  withBackgroundTaskPlaceholder,
} from "./composerViewModelHelpers";

function resolveComposerAttachmentState(
  input: DeriveComposerSnapshotInput,
  ctx: { readonly editing: boolean; readonly sendingActiveNow: boolean; readonly quoteConflictReason: string },
) {
  const sessionCaps = input.sessionCapabilities ?? null;
  const inputImages = input.inputImages ?? [];
  const localInputsCount = input.localInputsCount ?? 0;
  const editingQueuedRecord = input.editingQueuedRecord ?? null;

  // 按 6072e9be6 恢复（LP-0479 / C5-0017 / C4-0212..C4-0219）：旧位置 assets/harness/features/composer/composer-view-model.js:299-348
  const localFileCap = input.localFileInputSupported !== undefined ? input.localFileInputSupported : sessionCaps ? sessionCaps.localFileInput === true : true;
  const resolvedUnsupportedFiles = Boolean(input.unsupportedFiles || (localInputsCount > 0 && localFileCap !== true));
  const unifiedStaged = input.unifiedStagedInputs !== undefined ? input.unifiedStagedInputs : sessionCaps?.unifiedStagedInputs === true;
  const desktopCodexImageCap = input.desktopCodexImageInput !== undefined ? input.desktopCodexImageInput : sessionCaps?.desktopCodexImageInput === true;
  const imageInputCap =
    input.imageInputSupported !== undefined ? input.imageInputSupported : resolveBackendSessionCapability("imageInput", input.backend, sessionCaps);
  // 按 6072e9be6 恢复（LP-0061）：Claude/AGY 队列图片编辑能力仅读取当前匹配会话 capabilities，不借用 Codex 全局能力。
  const queuedImageEditingCap =
    input.queuedImageEditingSupported !== undefined
      ? input.queuedImageEditingSupported
      : resolveThreadQueueCapability("queuedImageEditing", {
          backend: input.backend,
          threadId: input.threadId ?? null,
          thread: input.thread ?? null,
          sessionCapabilities: sessionCaps,
        });
  const hasStagedInputImages = inputImages.some(image => image?.staged === true);
  const resolvedConvertingStagedImages = !unifiedStaged && Boolean(input.convertingStagedImages);
  const resolvedStagedConversionNote = !unifiedStaged ? (input.stagedConversionNote ?? "") : "";
  const canAutoInlineStaged =
    !unifiedStaged &&
    !ctx.editing &&
    !input.readOnly &&
    !input.deleting &&
    !ctx.sendingActiveNow &&
    !input.busyStopping &&
    (Boolean(input.creating) || Boolean(input.threadId)) &&
    hasStagedInputImages &&
    (input.backend === "claude" || input.backend === "antigravity") &&
    desktopCodexImageCap &&
    Boolean(input.canInlineStagedImages);
  const adaptingStagedImages = resolvedConvertingStagedImages || canAutoInlineStaged;
  const resolvedUnsupportedStagedImages = Boolean(
    input.unsupportedStagedImages ||
      (!unifiedStaged &&
        !adaptingStagedImages &&
        hasStagedInputImages &&
        (input.backend === "claude" || input.backend === "antigravity" || !desktopCodexImageCap)),
  );
  const resolvedUnsupportedImages = Boolean(
    input.unsupportedImages ||
      resolvedUnsupportedStagedImages ||
      (!ctx.editing && inputImages.length > 0 && !imageInputCap) ||
      (Boolean(editingQueuedRecord?.imageEditing) && inputImages.length > 0 && !queuedImageEditingCap),
  );
  const queueImageNote =
    editingQueuedRecord?.state === "editing" && queuedEditHasOriginalImages(editingQueuedRecord) && !editingQueuedRecord.imageEditing
      ? editingQueuedRecord.imageRemoval
        ? "当前运行的服务仅支持删除原图；更新程序后可添加图片。"
        : queuedImageEditingCap
          ? "部分原图片无法安全编辑，本次仅修改文字，原图片会保留。"
          : "当前运行的服务仅支持修改文字，原图片会保留；更新程序后可增删图片。"
      : "";

  const attachmentNoteText = resolvedUnsupportedFiles
    ? "当前远程服务尚不支持文件和文件夹发送，请更新服务；附件已保留。"
    : adaptingStagedImages
      ? "正在适配图片以供当前实例发送…"
      : resolvedUnsupportedStagedImages
        ? resolvedStagedConversionNote || "原图仅支持在具备此能力的 Elves 本机 Codex 会话发送，图片已保留。"
        : resolvedUnsupportedImages
          ? input.editingQueued
            ? "当前运行的服务尚不支持编辑队列图片，修改已保留，请更新程序后再发送。"
            : "当前运行的服务尚不支持图片发送，请更新程序后再发送。"
          : // 阻塞性引用冲突须优先于非阻塞队列原图说明展示，确保无 hover tooltip 的触屏端直接可见无法发送的原因。
            ctx.quoteConflictReason || queueImageNote;
  const attachmentNoteHidden = !resolvedUnsupportedFiles && !adaptingStagedImages && !resolvedUnsupportedImages && !queueImageNote && !ctx.quoteConflictReason;

  return {
    resolvedStagedConversionNote,
    fields: {
      unsupportedFiles: resolvedUnsupportedFiles,
      adaptingStagedImages,
      unsupportedStagedImages: resolvedUnsupportedStagedImages,
      unsupportedImages: resolvedUnsupportedImages,
      queueImageNote,
      attachmentNoteText,
      attachmentNoteHidden,
    },
  };
}

/**
 * 统一推导输入区视图快照（LP-0479 / LP-0481 / LP-0483 / LP-0484）：
 * - 对齐 6072e9be6 `features/composer/composer-view-model.js:221-725`；
 * - W1 已移除定时发送分支，完整恢复目标模式与引用互斥、localFileInput 与 8 种附件/队列原图限制文案、
 *   压缩期间不锁输入/附件/队列编辑、4 态顶部发送状态文案、主按钮文案、受限降级、5 类能力阻塞、
 *   10+ 种状态动态 placeholder、侧边 `dynamicSidePlaceholder`（含桌面/手机/Android 区分）及模型待确认态。
 */
export function deriveComposerSnapshot(input: DeriveComposerSnapshotInput): DerivedComposerSnapshot {
  const {
    backend,
    action = "send",
    creating = false,
    connected = true,
    readOnly = false,
    sessionTypeEnabled = true,
    text,
    selectedSkills = [],
    selectedFileMentions = [],
    selectedInlineQuotes = [],
    quotedReferences = [],
    goalAllowed = true,
    editingMessage = false,
    editingQueued = false,
    editingQueuedRecord = null,
    touchOnly = detectTouchShortcutEnvironment(),
    claudeNativeQueue = true,
    thread = null,
    threadId = null,
    blockedBy = "",
  } = input;

  const editing = editingMessage || editingQueued;
  const hasExplicitGoal = Boolean(input.selectedGoal || input.goalMode);
  const typedGoal =
    typeof text === "string"
      ? resolveTypedGoalPrefix(text, {
          backend,
          backendGoalReady: goalAllowed,
          selectedSkills: [...selectedSkills, ...selectedFileMentions, ...selectedInlineQuotes],
          unsupportedGoalControl: (value: string) => antigravityUnsupportedGoalControl(value, { backend }),
        })
      : null;
  // 队列编辑态下不得进入 goalMode；typedGoal 已以 backendGoalReady: goalAllowed 守卫，
  // 当草稿恢复了 selectedGoal 但 !goalAllowed 时保持 goalMode === true，与提交侧同步禁用并展示 goalReason / quoteConflictReason。（LP-0479 按 6072e9be6 恢复）
  const resolvedGoalMode = !editingQueued && (hasExplicitGoal || Boolean(typedGoal));
  const sliceTypedGoal = resolvedGoalMode && Boolean(typedGoal) && !hasExplicitGoal;
  const effectiveFileMentions = sliceTypedGoal && typedGoal ? shiftOffsetItems(selectedFileMentions, typedGoal.end) : selectedFileMentions;
  const effectiveInlineQuotes = sliceTypedGoal && typedGoal ? shiftOffsetItems(selectedInlineQuotes, typedGoal.end) : selectedInlineQuotes;
  const effectiveSkillsForPrompt = sliceTypedGoal && typedGoal ? shiftOffsetItems(selectedSkills, typedGoal.end) : selectedSkills;
  const effectivePrompt =
    typeof text === "string"
      ? String(
          composerPrompt(
            sliceTypedGoal && typedGoal ? text.slice(typedGoal.end) : text,
            effectiveSkillsForPrompt,
            resolvedGoalMode,
            effectiveFileMentions,
            effectiveInlineQuotes,
          ) ?? "",
        )
      : "";
  const hasQuotes = quotedReferences.length > 0 || selectedInlineQuotes.length > 0;
  // 用户要求（2026-12-08）：去除“斜杠命令暂不支持附带引用”提示与拦截，统一目标模式与引用互斥单源口径：
  // 仅真实 goalMode（含选中目标按钮与允许目标模式下手打 `/goal` / Codex·Claude `/gooal` 前缀）或非 goalMode 下最终序列化文本
  // effectivePrompt 精确命中 `/goal`（isGoalSlashPrompt）时拦截，与后端 quote_refs::is_goal_slash_prompt 及队列/消息编辑 100% 一致。（LP-0479 按 6072e9be6 恢复）
  // 同步核对：message-edit.ts、quotes/model.js 与 crates/elves-harness/src/quote_refs.rs。
  const hasGoalSlashConflict = resolvedGoalMode || isGoalSlashPrompt(effectivePrompt);
  const hasAnyDraftAttachments = (input.localInputsCount ?? 0) > 0 || (input.inputImages?.length ?? 0) > 0;
  const derivedClaudeGoalAttachmentReason =
    backend === "claude" && hasGoalSlashConflict && hasAnyDraftAttachments ? "Claude 原生目标暂不支持附件，请先移除附件或取消目标模式。" : "";
  const derivedQuoteConflictReason = hasQuotes && hasGoalSlashConflict ? "目标模式暂不支持附带引用，请先清空引用或取消目标模式。" : "";
  const quoteConflictReason = (input.activeQuoteConflict ?? "") || derivedQuoteConflictReason || derivedClaudeGoalAttachmentReason;

  const activeSubmissionPhase = input.activeSubmissionPhase ?? "";
  const sendingActiveNow = Boolean(input.busySending || action === "sending" || activeSubmissionPhase);
  const { resolvedStagedConversionNote, fields: attachmentFields } = resolveComposerAttachmentState(input, { editing, sendingActiveNow, quoteConflictReason });

  // 用户要求压缩期间队列编辑与普通草稿一样可修改和发送，不能联动锁住输入框、附件或发送按钮；
  // 但实例类型在设置中停用时必须同步禁用附件增删，与输入框和发送按钮保持一致。（LP-0479 按 6072e9be6 恢复）
  const resolvedPromptReadOnly = input.promptReadOnly !== undefined ? input.promptReadOnly : readOnly;
  const missingTarget = !creating && !threadId;
  const commonDraftControlsDisabled =
    !sessionTypeEnabled ||
    Boolean(input.closed) ||
    Boolean(input.deleting) ||
    sendingActiveNow ||
    Boolean(input.busyStopping) ||
    editingMessage ||
    (editing && Boolean(input.hasPendingReceipt)) ||
    editingQueuedRecord?.state === "starting" ||
    Boolean(editingQueuedRecord?.hydrating) ||
    missingTarget;
  const inputAttachmentsDisabled = Boolean(commonDraftControlsDisabled || readOnly || !connected);
  // 引用胶囊属纯本地草稿状态：硬离线继续编辑草稿期间（promptReadOnly === false，readOnly 含 !connected）
  // 仍允许预览、移除或清空刚加入的引用，仅在业务只读、发送锁定等场景禁用。（LP-0479 按 6072e9be6 恢复）
  const quotesBarDisabled = Boolean(commonDraftControlsDisabled || resolvedPromptReadOnly);

  // 按 6072e9be6 恢复（LP-0479 / C4-0220..C4-0223）：旧位置 assets/harness/features/composer/composer-view-model.js:380-395
  const derivedSendingLabel = sendingActiveNow
    ? activeSubmissionPhase === "syncing"
      ? "同步中…"
      : "发送中…"
    : input.receiptSending
      ? "发送中…"
      : input.busyStopping
        ? "正在停止…"
        : input.queuedEditAction === "cancelQueuedEdit"
          ? "处理中…"
          : input.queuedEditAction === "editQueued"
            ? "发送中…"
            : "";
  const resolvedSendingLabel = (input.sendingLabel ?? "") || derivedSendingLabel;
  const isEditingQueuedLoading = Boolean(input.editingQueuedLoading || editingQueuedRecord?.state === "starting" || editingQueuedRecord?.hydrating);
  const effectiveQuotaLimited =
    typeof input.quotaLimited === "boolean" ? input.quotaLimited : Boolean(thread?.quotaLimited === true) || blockedBy === "quota-limited";
  const validScheduledAt =
    typeof input.scheduledAtMs === "number" && Number.isFinite(input.scheduledAtMs) && input.scheduledAtMs > 0 ? input.scheduledAtMs : null;
  const hasScheduledCompact = validScheduledAt !== null && input.compactMode === true;
  const resolvedHasDraft =
    typeof input.hasDraft === "boolean"
      ? input.hasDraft
      : typeof text === "string"
        ? Boolean(effectivePrompt || hasScheduledCompact || (input.localInputsCount ?? 0) > 0 || (input.inputImages?.length ?? 0) > 0 || hasQuotes)
        : true;
  const resolvedSupportsQueue =
    backend === "claude"
      ? Boolean(claudeNativeQueue)
      : typeof (thread?.capabilities as Readonly<Record<string, unknown>> | undefined)?.queue === "boolean"
        ? (thread?.capabilities as Readonly<Record<string, unknown>>).queue === true
        : true;
  const resolvedCompactionBlockedState = (input.compactionBlockedState ?? "") || (input.compactionSendReason ? "compaction-unsupported" : "");
  const hasThread = input.hasThread ?? true;
  const resolvedSupportsScheduled =
    input.supportsScheduled !== undefined ? input.supportsScheduled === true : input.sessionCapabilities?.scheduledMessages === true;
  // ARCH-003 / LP-0405 / LP-0061 / LP-0087 / Wave 2：发送禁用态（blockedBy）统一交由 core/action-guards.js::resolveComposerBlockedState 单源裁决，
  // 消除分散手写条件带来的 quotaLimited、editingMessage、images-unsupported、permissions-saving、fast-saving、定时发送与已有目标 /goal 阻断漂移。
  const blockedGuardSnapshot = buildComposerGuardSnapshot({
    thread,
    threadId: threadId || null,
    connected: Boolean(connected),
    instanceEnabled: Boolean(sessionTypeEnabled),
    readOnly: Boolean(readOnly),
    closed: Boolean(input.closed),
    ownedElsewhere: Boolean(input.ownedElsewhere),
    deleting: Boolean(input.deleting),
    creating: Boolean(creating),
    hasThread: Boolean(!creating && hasThread),
    backend,
    running: Boolean(input.active),
    compacting: Boolean(input.compacting || input.compactingActive),
    busySending: Boolean(sendingActiveNow),
    busyStopping: Boolean(input.busyStopping),
    pendingReceipt: Boolean(input.hasPendingReceipt),
    quotaLimited: Boolean(effectiveQuotaLimited),
    goalMode: false,
    scheduling: validScheduledAt !== null,
    scheduledAtMs: validScheduledAt,
    editingMessage: Boolean(editingMessage),
    editingQueued: Boolean(editingQueued),
    editingQueuedLoading: isEditingQueuedLoading,
    hasDraft: resolvedHasDraft,
    hasQuoteGoalConflict: Boolean(quoteConflictReason),
    claudeModelsReady: Boolean(input.claudeModelsReady ?? true),
    supportsQueue: resolvedSupportsQueue,
    supportsScheduled: resolvedSupportsScheduled || validScheduledAt !== null,
    supportsSendMode: Boolean(input.sessionSendModeSupported),
    attachmentsLoading: Boolean(input.attachmentsLoading),
    permissionsSaving: Boolean(input.permissionsSaving),
    fastSaving: Boolean(input.fastSaving),
  });
  const blockedState = resolveComposerBlockedState(blockedGuardSnapshot, {
    action,
    compactionBlockedState: resolvedCompactionBlockedState,
    unsupportedImages: Boolean(attachmentFields.unsupportedImages),
    unsupportedFiles: Boolean(attachmentFields.unsupportedFiles),
    unsupportedProjectless: Boolean(input.unsupportedProjectless),
    // 当同时存在引用冲突且 goalReason 为空时，由 hasQuoteGoalConflict 优先裁决为 quotes-conflict（对齐 LP-0081 & composer-view-model.js:586）。
    goalBlocked: Boolean(resolvedGoalMode && (Boolean(input.goalReason) || (!goalAllowed && !quoteConflictReason))),
    allowQueuedEditSubmit: Boolean(editingQueued && !isEditingQueuedLoading),
  });
  const resolvedBlockedBy = blockedBy && blockedBy !== "ready" ? blockedBy : blockedState.blockedBy === "ready" ? "" : blockedState.blockedBy;
  const resolvedSendDisabled = Boolean(blockedState.disabled || (blockedBy && blockedBy !== "ready"));

  // 用户拍板（OPT-003 + OPT-010，2026-12-08）：执行中可引导态将发送按钮图标切换为 steer 以便一眼区分「引导 vs 排队」，
  // 桌面可发送态的 Tooltip 同步拼接当前发送快捷键，手机/触屏与停止态保持无快捷键精简文案；受限态静默自动降级为排队。（LP-0481 按 6072e9be6 恢复）
  const effectiveSendMode =
    !creating && !resolvedGoalMode && !validScheduledAt && !editing && !input.queueOnly
      ? resolveEffectiveSessionSendMode({
          preference: input.sendMode ?? "queue",
          backend,
          thread,
          active: Boolean(input.active),
          compacting: Boolean(input.compacting),
          claudeNativeQueue,
          hasPendingRequests: Boolean(input.hasPendingRequests),
          serviceSupported: Boolean(input.sessionSendModeSupported),
        })
      : { preferred: "queue", effective: "idle", restricted: false, restrictedReason: "" };

  const shortcutLabels = formatSendShortcutLabels(input.sendShortcut ?? "ctrl_enter", input.isMac === undefined ? undefined : { isMac: input.isMac });
  const uiCopy = resolveComposerUiCopy(input, {
    resolvedPromptReadOnly,
    editing,
    resolvedGoalMode,
    resolvedSendingLabel,
    resolvedBlockedBy,
    blockedGuardReason: blockedState.guard?.reason ?? "",
    quoteConflictReason,
    effectiveSendMode,
    shortcutLabels,
    touchOnly,
    attachmentState: { ...attachmentFields, resolvedStagedConversionNote },
  });
  const model = deriveComposerModelView({
    backend,
    models: input.models,
    selectedModelId: input.selectedModelId,
    reasoningEffort: input.reasoningEffort,
    modelsLoading: input.modelsLoading,
    threadId,
    hasThread,
    modelLoadError: input.modelLoadError,
    pendingModelChange: input.pendingModelChange,
    pendingEffortChange: input.pendingEffortChange,
    explicitNativeChangeState: input.explicitNativeChangeState,
  });

  return {
    action,
    goalMode: resolvedGoalMode,
    effectivePrompt,
    quoteConflictReason,
    ...attachmentFields,
    inputAttachmentsDisabled,
    quotesBarDisabled,
    sendingLabel: resolvedSendingLabel,
    blockedBy: resolvedBlockedBy,
    sendDisabled: resolvedSendDisabled,
    ...uiCopy,
    effectiveSendMode,
    model,
  };
}

// 按 6072e9be6 恢复（LP-0536 / LP-0405）：旧位置 assets/harness/features/composer/session-send-controller.js:233-286 & core/action-guards.js:1015
// 移除硬编码 quotaLimited: false，统一经 core/action-guards.js::evaluateComposerGuards 单源评估发送/排队/引导/停止/目标/编辑末条/分支门禁。
export function evaluateComposerThreadActionGuards(input: Readonly<Record<string, unknown>> = {}) {
  const thread = input.thread && typeof input.thread === "object" ? (input.thread as Record<string, unknown>) : null;
  const quotaLimited = typeof input.quotaLimited === "boolean" ? input.quotaLimited : thread?.quotaLimited === true;
  const snapshot = buildComposerGuardSnapshot({ ...input, quotaLimited });
  const evaluated = evaluateComposerGuards(snapshot);
  return {
    snapshot: evaluated.snapshot,
    send: evaluated.send,
    queue: evaluated.queue,
    steer: evaluated.steer,
    stop: evaluated.stop,
    startGoal: evaluated.startGoal,
    editLastMessage: evaluated.editLastMessage,
    forkOrRewind: evaluated.forkOrRewind,
    // 保留显式具名函数引用确保集中门禁可静态审计
    canSendMessage,
    canQueueMessage,
    canStartGoal,
    canStopTurn,
    canEditLastMessage,
    canForkOrRewind,
    canSteerRunningTurn,
  };
}

/**
 * 结合运行时 session 能力与当前线程元数据，将 PromptComposerProps 映射为统一的 DerivedComposerSnapshot 与菜单能力门控。
 * （LP-0478 / LP-0481 / LP-0483 / LP-0484 / LP-0536）
 */
export function buildPromptComposerRuntimeView(
  props: PromptComposerProps,
  runtime: {
    readonly showStopButton?: boolean;
    readonly hasSubmittableContent?: boolean;
    readonly selectedThreadId: string | null;
    readonly sessionCapabilities: Readonly<Record<string, unknown>> | null;
    readonly threadMeta: Readonly<Record<string, unknown>> | null;
    readonly localInputsSupported?: boolean;
  },
): {
  readonly viewModel: DerivedComposerSnapshot;
  readonly primaryAction: "sending" | "stop" | "send";
  readonly showStopButton: boolean;
  readonly modelBtnDisabled: boolean;
  readonly effectiveHasBackgroundTasks: boolean;
  readonly goalSupported: boolean;
  readonly localFilesSupported: boolean;
  readonly localFilesDisabled: boolean;
  readonly imagesDisabled: boolean;
  readonly guards: ReturnType<typeof evaluateComposerGuards>;
} {
  const {
    backend,
    capabilities,
    attachments = [],
    goalMode = false,
    confirmedRunning = false,
    sending = false,
    sendShortcut = "ctrl_enter",
    hasBackgroundTasks = false,
  } = props;
  const sessionCaps = runtime.sessionCapabilities;
  const threadMetaRec = runtime.threadMeta;
  const threadCaps = (threadMetaRec?.capabilities ?? null) as Readonly<Record<string, unknown>> | null;
  const nativeChanges = ((threadMetaRec?.nativeSettings as Readonly<Record<string, unknown>> | undefined)?.changes ?? null) as Readonly<
    Record<string, { readonly state?: string } | undefined>
  > | null;
  const pendingModelChange =
    !props.isSidePane && backend === "claude" && nativeChanges?.model && ["pending", "confirmation", "confirming"].includes(nativeChanges.model.state ?? "")
      ? nativeChanges.model
      : null;
  const pendingEffortChange =
    !props.isSidePane && backend === "claude" && nativeChanges?.effort && ["pending", "confirmation", "confirming"].includes(nativeChanges.effort.state ?? "")
      ? nativeChanges.effort
      : null;

  const localInputAttachments = attachments.filter(item => item.kind !== "image" && item.kind !== "staged-image");
  const imageAttachments = attachments.filter(item => item.kind === "image" || item.kind === "staged-image");
  // 按 6072e9be6 恢复（LP-0126）：旧位置 scripts/harness-ui-state/06-sidebar-prompt-queue-receipts.case.mjs:3529-3555 & assets/harness/attachments.js:1340
  // 区分当前宿主是否支持本地文件输入（不支持时隐藏「文件和文件夹」）与旧服务 localFileInput===false（保留入口但禁用，避免静默丢弃附件）。
  const localFilesSupported = typeof runtime.localInputsSupported === "boolean" ? runtime.localInputsSupported : Boolean(localInputBridge());
  const claudeGoalBlocksAttachments = backend === "claude" && goalMode === true;
  const localFilesDisabled = claudeGoalBlocksAttachments || (sessionCaps ? sessionCaps.localFileInput === false : false);
  const serverLocalFileInputSupported = sessionCaps ? sessionCaps.localFileInput === true : true;
  const imagesDisabled = claudeGoalBlocksAttachments || !resolveBackendSessionCapability("imageInput", backend, sessionCaps);
  // 用户明确要求：临时侧边会话不包含目标模式，仅能力显式开启的持久侧边支持。（LP-0085 按 6072e9be6 恢复）
  const goalSupported =
    capabilities.canUseGoalAndSchedule &&
    (sessionCaps ? sessionCaps.goalComposer !== false : true) &&
    (props.creating === true || threadCaps?.goalComposer !== false);
  const extendedProps = props as PromptComposerProps & {
    readonly sendingPhase?: "sending" | "syncing" | "";
    readonly busyStopping?: boolean;
    readonly receiptSending?: boolean;
    readonly editingMessage?: boolean;
    readonly editingQueuedRecord?: ComposerEditingQueuedRecord | null;
    readonly queuedEditState?: "starting" | "editing" | "" | null;
    readonly sessionTypeEnabled?: boolean;
    readonly convertingStagedImages?: boolean;
    readonly pendingEditRequest?: { readonly action?: string } | null;
    readonly permissionsSaving?: boolean;
    readonly permissionSaving?: boolean;
    readonly fastSaving?: boolean;
    readonly attachmentsLoading?: boolean;
    readonly compactionSendReason?: string;
    readonly compactionInProgress?: boolean;
  };
  const compactionSendReason = extendedProps.compactionSendReason ?? "";
  const compactingActive = extendedProps.compactionInProgress !== undefined ? extendedProps.compactionInProgress : props.compacting === true;
  const compactionQueueOnly = Boolean(
    props.compacting &&
      !compactionSendReason &&
      backend === "codex" &&
      !props.creating &&
      !goalMode &&
      !props.editingQueued &&
      sessionCaps?.compactionQueueSend !== false,
  );
  const claudeNativeQueue = typeof threadCaps?.claudeNativeQueue === "boolean" ? threadCaps.claudeNativeQueue : threadCaps?.queue !== false;
  const hasPendingReceipt = (props.pendingReceipts ?? []).some(item => item.kind !== "failed_recovery" && item.kind !== "instance_disabled");
  const pendingEditAction = extendedProps.pendingEditRequest?.action;
  const queuedEditAction: "" | "editQueued" | "cancelQueuedEdit" =
    pendingEditAction === "cancelQueuedEdit" ? "cancelQueuedEdit" : pendingEditAction === "editQueued" ? "editQueued" : "";
  const primaryAction =
    runtime.showStopButton !== undefined && runtime.hasSubmittableContent === undefined
      ? sending
        ? "sending"
        : runtime.showStopButton
          ? "stop"
          : "send"
      : resolveComposerPrimaryAction({
          backend,
          sending,
          editingQueued: props.editingQueued === true,
          goalMode,
          scheduledAtMs: props.scheduledAtMs ?? null,
          active: confirmedRunning === true,
          compacting: compactingActive,
          hasSendableInput: runtime.hasSubmittableContent === true,
          hasPendingReceipt,
          hasThread: props.creating !== true,
          claudeNativeQueue,
        });
  const showStopButton = primaryAction === "stop";
  const effectiveHasBackgroundTasks = Boolean(hasBackgroundTasks || hasActiveThreadBackgroundTasks(threadMetaRec));
  // 按 6072e9be6 恢复（LP-0060 C2-0224）：透传 editingMessage 与 busyStopping，消息编辑及队列草稿态均允许选择模型、仅提交/回执待确认/断连时锁定。
  const modelBtnDisabled = resolveModelButtonDisabled({
    disabled: props.disabled === true,
    readOnly: capabilities.readOnly,
    deleting: props.deleting === true,
    editingQueued: props.editingQueued === true,
    editingMessage: extendedProps.editingMessage === true,
    sending,
    busyStopping: extendedProps.busyStopping === true,
    hasPendingReceipt,
    connected: props.connected ?? true,
  });

  const isQuotaLimited = !props.creating && !props.editingQueued && (props.quotaLimited === true || threadMetaRec?.quotaLimited === true);
  const resolvedPermissionsSaving = Boolean(extendedProps.permissionsSaving === true || extendedProps.permissionSaving === true);
  // 按 6072e9be6 修复（LP-0207）：旧位置 composer-view-model.js:577；仅实际写入保存（saving）阻塞发送，不得因目录加载（loading）误置 fast-saving。
  const resolvedFastSaving = Boolean(extendedProps.fastSaving === true || props.fastMode?.saving === true);
  const resolvedEditingQueuedLoading = Boolean(
    extendedProps.queuedEditState === "starting" || extendedProps.editingQueuedRecord?.state === "starting" || extendedProps.editingQueuedRecord?.hydrating,
  );
  const resolvedSessionTypeEnabled = props.instanceDisabled === true ? false : (extendedProps.sessionTypeEnabled ?? true);
  const resolvedQueuedImageEditingSupported = resolveThreadQueueCapability("queuedImageEditing", {
    backend,
    threadId: props.creating ? null : runtime.selectedThreadId,
    thread: threadMetaRec,
    sessionCapabilities: sessionCaps,
  });
  const validPropScheduledAt =
    typeof props.scheduledAtMs === "number" && Number.isFinite(props.scheduledAtMs) && props.scheduledAtMs > 0 ? props.scheduledAtMs : null;
  const resolvedPropSupportsScheduled =
    !(props.isSidePane === true && !capabilities.canUseGoalAndSchedule) &&
    (props.supportsScheduled !== undefined ? props.supportsScheduled === true : sessionCaps?.scheduledMessages === true);
  const disabledReceipt = (props.pendingReceipts ?? []).find(item => item.kind === "instance_disabled");
  const runtimeGuardSnapshot = buildComposerGuardSnapshot({
    thread: threadMetaRec,
    threadId: props.creating ? null : runtime.selectedThreadId,
    connected: props.connected ?? true,
    instanceEnabled: resolvedSessionTypeEnabled,
    instanceDisabledReason: disabledReceipt?.guardReason,
    readOnly: capabilities.readOnly,
    closed: Boolean(props.sideExpiredMode),
    ownedElsewhere: props.externalWriter === true,
    deleting: props.deleting === true,
    creating: props.creating === true,
    hasThread: props.creating ? false : Boolean(threadMetaRec || runtime.selectedThreadId),
    backend,
    running: confirmedRunning === true,
    compacting: props.compacting === true,
    busySending: sending,
    busyStopping: extendedProps.busyStopping === true,
    pendingReceipt: hasPendingReceipt,
    quotaLimited: isQuotaLimited,
    goalMode,
    scheduling: validPropScheduledAt !== null,
    scheduledAtMs: validPropScheduledAt,
    editingMessage: extendedProps.editingMessage === true,
    editingQueued: props.editingQueued === true,
    editingQueuedLoading: resolvedEditingQueuedLoading,
    hasDraft: runtime.hasSubmittableContent !== undefined ? runtime.hasSubmittableContent : true,
    supportsQueue: backend === "claude" ? claudeNativeQueue : typeof threadCaps?.queue === "boolean" ? threadCaps.queue : true,
    isSideThread: props.isSidePane === true,
    isTemporarySideThread: props.isSidePane === true && !capabilities.canUseGoalAndSchedule,
    supportsGoal: goalSupported,
    supportsScheduled: resolvedPropSupportsScheduled,
    supportsSendMode: props.canSteerOnSend === true || sessionCaps?.sessionSendMode === true,
    attachmentsLoading: extendedProps.attachmentsLoading === true,
    permissionsSaving: resolvedPermissionsSaving,
    fastSaving: resolvedFastSaving,
  });
  const guards = evaluateComposerGuards(runtimeGuardSnapshot);
  const viewModel = deriveComposerSnapshot({
    backend,
    action: primaryAction,
    creating: props.creating,
    fixedThread: props.isSidePane === true,
    dynamicSidePlaceholder: true,
    connected: props.connected ?? true,
    readOnly: capabilities.readOnly,
    promptReadOnly: capabilities.readOnly,
    readOnlyReason: typeof threadMetaRec?.readOnlyReason === "string" ? threadMetaRec.readOnlyReason : "",
    closed: Boolean(props.sideExpiredMode),
    ownedElsewhere: props.externalWriter === true,
    deleting: props.deleting === true,
    sessionTypeEnabled: resolvedSessionTypeEnabled,
    active: confirmedRunning === true,
    compacting: props.compacting === true,
    compactingActive,
    compactionSendReason,
    queueOnly: compactionQueueOnly,
    text: props.text,
    selectedGoal: goalMode,
    selectedSkills: props.skills as readonly ComposerOffsetItem[] | undefined,
    selectedFileMentions: props.fileMentions as readonly ComposerOffsetItem[] | undefined,
    selectedInlineQuotes: props.inlineQuotes as readonly ComposerOffsetItem[] | undefined,
    quotedReferences: props.quotes,
    goalMode,
    // 按 6072e9be6 恢复（LP-0087 C2-0044）：goalAllowed 仅表示能力级支持（不含 goalDisabledReason 运行态阻断），
    // 确保已有未完成目标时手打 `/goal ...` 仍识别为 goalMode 并由 goalReason 阻断提交且保留原输入文本。
    goalAllowed: goalSupported,
    goalReason: props.goalDisabledReason ?? "",
    editingMessage: extendedProps.editingMessage === true,
    editingQueued: props.editingQueued === true,
    editingQueuedLoading: resolvedEditingQueuedLoading,
    editingQueuedRecord: extendedProps.editingQueuedRecord ?? null,
    attachmentsLoading: extendedProps.attachmentsLoading === true,
    permissionsSaving: resolvedPermissionsSaving,
    fastSaving: resolvedFastSaving,
    quotaLimited: isQuotaLimited,
    hasDraft: runtime.hasSubmittableContent !== undefined ? runtime.hasSubmittableContent : true,
    busySending: sending,
    busyStopping: extendedProps.busyStopping === true,
    activeSubmissionPhase: extendedProps.sendingPhase ?? (sending ? "sending" : ""),
    receiptSending: extendedProps.receiptSending === true,
    queuedEditAction,
    hasPendingReceipt,
    hasPendingRequests: props.hasPendingRequests === true,
    scheduledAtMs: validPropScheduledAt,
    compactMode: validPropScheduledAt !== null && props.compactMode === true,
    supportsScheduled: resolvedPropSupportsScheduled,
    sendMode: props.canSteerOnSend ? "steer" : (props.sendMode ?? "queue"),
    sessionSendModeSupported: props.canSteerOnSend === true || props.hasPendingRequests === true || sessionCaps?.sessionSendMode === true,
    sendShortcut,
    touchOnly: detectTouchShortcutEnvironment(),
    claudeNativeQueue,
    remoteQueue: threadCaps?.remoteQueue === true,
    serviceSide: threadMetaRec?.serviceSide === true,
    thread: threadMetaRec,
    threadId: props.creating ? null : runtime.selectedThreadId,
    hasThread: props.creating ? false : Boolean(threadMetaRec || runtime.selectedThreadId),
    hasBackgroundTasks: effectiveHasBackgroundTasks,
    localInputsCount: localInputAttachments.length,
    inputImages: imageAttachments.map(item => ({ staged: item.kind === "staged-image" || Boolean(item.staged) })),
    sessionCapabilities: sessionCaps,
    localFileInputSupported: serverLocalFileInputSupported,
    unifiedStagedInputs: props.unifiedStagedInputs ?? (sessionCaps ? sessionCaps.unifiedStagedInputs === true : undefined),
    desktopCodexImageInput: sessionCaps ? sessionCaps.desktopCodexImageInput === true : undefined,
    imageInputSupported: !imagesDisabled,
    // 按 6072e9be6 恢复（LP-0061 C2-0360）：Claude/AGY 队列图片编辑能力由当前匹配会话报告，严禁借用 Codex 全局能力。
    queuedImageEditingSupported: resolvedQueuedImageEditingSupported,
    convertingStagedImages: extendedProps.convertingStagedImages === true,
    stagedConversionNote: props.stagedImageDowngradeNote ?? "",
    unsupportedProjectless:
      props.creating === true && !props.selectedProjectId && !resolveBackendSessionCapability("projectlessCreation", backend, sessionCaps),
    // 按 6072e9be6 恢复（LP-0536 / LP-0405）：旧位置 assets/harness/features/composer/session-send-controller.js:233-286 (commit 19f0b7025)
    // 真实透传 thread.quotaLimited 对应的额度受限提示，确保输入区发送按钮 title 明确展示受限原因。
    quotaLimitedReason: isQuotaLimited ? guards.send.reason || "当前额度受限，暂无法立即发送" : "",
    models: props.models,
    selectedModelId: props.selectedModelId,
    reasoningEffort: props.reasoningEffort,
    pendingModelChange,
    pendingEffortChange,
  });

  return {
    viewModel,
    primaryAction,
    showStopButton,
    modelBtnDisabled,
    effectiveHasBackgroundTasks,
    goalSupported,
    localFilesSupported,
    localFilesDisabled,
    imagesDisabled,
    guards,
  };
}
