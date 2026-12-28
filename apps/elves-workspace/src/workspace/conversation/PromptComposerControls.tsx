import { Icon, Spinner, cn } from "@elves/ui";
import { memo, useEffect, useRef } from "react";
import { formatScheduledTime } from "../../../../../assets/harness/format.js";
import { reportComposerSendEventBlocked } from "../../protocol/composer/send-timing";
import { FastModeToggle, PromptOptimizationControls, ScheduledSendDialog } from "./ComposerAuxBars";
import { shouldResetSlashSuppressionForOptimization } from "./ComposerBanners";
import { ContextUsageRingButton } from "./ComposerFooterBar";
import { ComposerAddMenuButton, ComposerHoverTooltip, ComposerModelEffortMenu, ComposerPermissionSelect } from "./ComposerToolbarMenus";
import type { DerivedComposerSnapshot } from "./composerViewModel";
import { COMPOSER_SEND_BUTTON_SIZE_PX, type SendDisposition } from "./conversationModel";
import type { PromptComposerSendControls } from "./promptComposerGuards";
import { type PromptComposerExtendedProps, buildPromptComposerAddMenuGuardSnapshot, resolvePromptComposerPermissionSelectProps } from "./promptComposerModel";
import type { PromptComposerProps, PromptEditorHandle } from "./promptComposerTypes";
import type { usePromptComposerHandlers } from "./usePromptComposerHandlers";
import { InlineQuotePreviewPopover, type InlineQuotePreviewState } from "./usePromptComposerLifecycle";

/** 按 6072e9be6 恢复（LP-0107 / UI-006）：应用优化结果或恢复原文写回编辑区时同步重置斜杠抑制与光标位置。 */
export function usePromptOptimizationSlashReset(
  promptOptimization: PromptComposerProps["promptOptimization"],
  textLength: number,
  resetSlashSuppression: () => void,
  setCaretPos: (pos: number) => void,
): void {
  const prevPromptOptRef = useRef<{ readonly status?: string; readonly optimizedText?: string } | null>({
    status: promptOptimization?.status,
    optimizedText: promptOptimization?.optimizedText,
  });

  useEffect(() => {
    const nextOpt = promptOptimization ? { status: promptOptimization.status, optimizedText: promptOptimization.optimizedText } : null;
    if (shouldResetSlashSuppressionForOptimization(prevPromptOptRef.current, nextOpt)) {
      resetSlashSuppression();
      setCaretPos(textLength);
    }
    prevPromptOptRef.current = nextOpt;
  }, [promptOptimization?.optimizedText, promptOptimization?.status, resetSlashSuppression, setCaretPos, textLength]);
}

export interface ComposerToolbarRowProps {
  readonly props: PromptComposerExtendedProps;
  readonly hasPromptText?: boolean;
  readonly viewModel: DerivedComposerSnapshot;
  readonly sendControls: PromptComposerSendControls;
  readonly modelBtnDisabled: boolean;
  readonly modelsLoading: boolean;
  readonly modelLoadError: string;
  readonly goalSupported: boolean;
  readonly localFilesSupported: boolean;
  readonly localFilesDisabled: boolean;
  readonly imagesDisabled: boolean;
  readonly isDisabled: boolean;
  readonly sending: boolean;
  readonly showStopButton: boolean;
  readonly hasSubmittableContent: boolean;
  readonly sendDisposition: SendDisposition;
  readonly compactForDock: boolean;
  readonly mobileScrollCollapsed: boolean;
  readonly onTriggerAttach: () => void;
  readonly onOpenScheduleDialog: () => void;
  readonly onSubmitCurrent: (options?: { readonly sendModeOverride?: "steer" }) => void;
  readonly onSendButtonPointerDown?: (event: React.PointerEvent<HTMLButtonElement>) => void;
  readonly onRestoreEditorFocus: () => void;
  readonly onCloseAutocompleteMenus?: () => void;
  readonly selectedThreadId?: string | null;
  readonly threadMeta?: Readonly<Record<string, unknown>> | null;
  readonly permissionsSaving: boolean;
  readonly fastSaving: boolean;
  readonly onUndoPromptOptimization?: () => void;
}

export function buildComposerToolbarRowProps(input: {
  readonly props: PromptComposerExtendedProps;
  readonly hasPromptText?: boolean;
  readonly viewState: {
    readonly viewModel: DerivedComposerSnapshot;
    readonly modelBtnDisabled: boolean;
    readonly goalSupported: boolean;
    readonly localFilesSupported: boolean;
    readonly imagesDisabled: boolean;
    readonly showStopButton: boolean;
    readonly selectedThreadId: string | null;
    readonly threadMeta: Readonly<Record<string, unknown>> | null;
  };
  readonly sendControls: PromptComposerSendControls;
  readonly modelsLoading: boolean;
  readonly modelLoadError: string;
  readonly isDisabled: boolean;
  readonly hasSubmittableContent: boolean;
  readonly sendDisposition: SendDisposition;
  readonly compactForDock: boolean;
  readonly mobileScrollCollapsed: boolean;
  readonly handlers: ReturnType<typeof usePromptComposerHandlers>;
  readonly onOpenScheduleDialog: () => void;
  readonly onSubmitCurrent: (options?: { readonly sendModeOverride?: "steer" }) => void;
  readonly onSendButtonPointerDown?: (event: React.PointerEvent<HTMLButtonElement>) => void;
  readonly onRestoreEditorFocus: () => void;
  readonly onCloseAutocompleteMenus?: () => void;
  readonly permissionsSaving: boolean;
  readonly fastSaving: boolean;
}): Omit<ComposerToolbarRowProps, "localFilesDisabled"> {
  const { props, viewState, handlers, ...rest } = input;
  return {
    ...rest,
    props,
    viewModel: viewState.viewModel,
    modelBtnDisabled: viewState.modelBtnDisabled,
    goalSupported: viewState.goalSupported,
    localFilesSupported: viewState.localFilesSupported,
    imagesDisabled: viewState.imagesDisabled,
    sending: props.sending === true,
    showStopButton: viewState.showStopButton,
    selectedThreadId: viewState.selectedThreadId,
    threadMeta: viewState.threadMeta,
    onTriggerAttach: () => void handlers.handleTriggerAttach(),
    onUndoPromptOptimization: props.onUndoPromptOptimization
      ? () => {
          handlers.resetSlashSuppression();
          props.onUndoPromptOptimization?.();
        }
      : undefined,
  };
}

export function buildComposerAddMenuBaseProps(toolbar: ComposerToolbarRowProps, addMenuGuardSnapshot: unknown) {
  const { props, isDisabled, selectedThreadId, threadMeta, goalSupported, localFilesSupported, imagesDisabled, onTriggerAttach } = toolbar;
  const { backend, capabilities, contextWindowInfo = null, creating = false, isSidePane = false, goalMode = false, scheduledAtMs = null } = props;
  const scheduledSupported = capabilities.canUseGoalAndSchedule && (props.supportsScheduled !== undefined ? props.supportsScheduled === true : true);
  const scheduledLabel = typeof scheduledAtMs === "number" && Number.isFinite(scheduledAtMs) && scheduledAtMs > 0 ? formatScheduledTime(scheduledAtMs) : "";
  return {
    backend,
    capabilities,
    creating,
    isSidePane,
    disabled: isDisabled,
    connected: props.connected ?? true,
    threadId: selectedThreadId,
    thread: threadMeta,
    instanceId: props.selectedInstanceId,
    projectId: props.selectedProjectId,
    scheduledSupported,
    scheduledAtMs,
    scheduledLabel,
    goalSupported,
    goalMode,
    goalDisabledReason: props.goalDisabledReason,
    canCompact: props.canCompact,
    compactionDisabled: props.compactionDisabled,
    compactMode: Boolean(scheduledAtMs && scheduledAtMs > 0 && props.compactMode),
    scheduledCompactionDisabled: props.scheduledCompactionDisabled,
    contextWindowInfo,
    localFilesSupported,
    imagesDisabled,
    guards: props.guards,
    guardSnapshot: addMenuGuardSnapshot,
    // 按 6072e9be6 恢复（Wave 2：LP-0103 / LP-0123 / LP-0126 / LP-0477 / LP-0478 / LP-0531）：
    // 聊天定时发送（scheduled_messages）随服务端 capabilities.scheduledMessages 真实能力位显隐并排在「+」菜单首位（严禁与已删除的主导航 scheduled_tasks 混淆）。
    onOpenScheduleDialog: scheduledSupported && props.onSetScheduledAt ? toolbar.onOpenScheduleDialog : undefined,
    onTriggerCompaction: props.onTriggerCompaction,
    onToggleCompactMode: props.onToggleCompactMode,
    onToggleGoalMode: props.onToggleGoalMode ?? (goalMode ? props.onClearGoalMode : undefined),
    onPickFilesAndFolders: props.onAddAttachments ? onTriggerAttach : undefined,
    onPickImages: props.onPickImages ?? (props.onAddAttachments ? onTriggerAttach : undefined),
    onRefreshAntigravityCatalog: props.onRefreshAntigravityCatalog,
    onOpenIntent: props.onComposerFocusIntent,
  };
}

export function buildComposerModelMenuBaseProps(toolbar: ComposerToolbarRowProps) {
  const { props, viewModel, modelBtnDisabled, modelsLoading, modelLoadError, onRestoreEditorFocus } = toolbar;
  const { capabilities, models = [], selectedModelId = "", reasoningEffort = "", allowUltraEffort = true } = props;
  return {
    isMainPane: props.paneId === "main-pane",
    models,
    selectedModelId,
    reasoningEffort,
    allowUltraEffort,
    canSwitchEffort: capabilities.canSwitchReasoningEffort,
    disabled: modelBtnDisabled,
    connected: props.connected ?? true,
    modelsLoading,
    modelLoadError,
    showUnavailable: true,
    modelButtonInitialLabel: props.paneId === "main-pane" ? "正在读取模型…" : "选择模型",
    nativeChangeState: viewModel.model.nativeChangeState,
    onModelChange: (nextModelId: string, nextEffort?: string) => {
      props.onModelChange?.(nextModelId);
      if (nextEffort && nextEffort !== reasoningEffort) {
        props.onReasoningEffortChange?.(nextEffort);
      }
    },
    onReasoningEffortChange: props.onReasoningEffortChange,
    onRestoreEditorFocus,
    onOpenIntent: props.onComposerFocusIntent,
  };
}

export function buildComposerFormSurfaceProps(params: {
  readonly props: PromptComposerExtendedProps;
  readonly handlers: ReturnType<typeof usePromptComposerHandlers>;
  readonly isDisabled: boolean;
  readonly isPromptDisabled: boolean;
  readonly isAttachmentLocked: boolean;
  readonly allowStagedVideoPreview: boolean;
  readonly projectNameById: ReadonlyMap<string, string>;
  readonly pmHostRef: React.RefObject<HTMLDivElement | null>;
  readonly placeholder: string;
  readonly compactForDock: boolean;
  readonly mobileScrollCollapsed: boolean;
  readonly lineCount: number;
}) {
  const {
    props,
    handlers,
    isDisabled,
    isPromptDisabled,
    isAttachmentLocked,
    allowStagedVideoPreview,
    projectNameById,
    pmHostRef,
    placeholder,
    compactForDock,
    mobileScrollCollapsed,
    lineCount,
  } = params;
  const {
    paneId,
    text,
    onTextChange,
    fileMentions = [],
    skills = [],
    inlineQuotes = [],
    quotes = [],
    attachments = [],
    goalMode = false,
    scheduledAtMs = null,
    createPromptEditor,
  } = props;

  const hasScheduledCompact = Boolean(scheduledAtMs && scheduledAtMs > 0 && props.compactMode);

  return {
    autocomplete: {
      menuId: handlers.autocompleteMenuId,
      activeQuery: handlers.activeTriggerQuery,
      slashItems: props.slashItems,
      // 按 6072e9be6 恢复（LP-0534）：透传已选 Skill 列表以精确排除已选 Skill 且保留带命名空间前缀的同名项。
      selectedSkills: skills,
      workspaceFiles: props.workspaceFiles,
      activeIndex: handlers.autocompleteIndex,
      onActiveIndexChange: handlers.setAutocompleteIndex,
      onSelectSlashItem: handlers.handleSelectSlashItem,
      onSelectFileMention: handlers.handleSelectFileMention,
      loadingFiles: props.loadingWorkspaceFiles,
      loadingSkills: props.loadingSkills,
      slashErrorMessage: props.slashErrorMessage,
      hasProject: props.hasProject ?? (props.creating ? Boolean(props.selectedProjectId) : true),
    },
    attachments: {
      attachments,
      disabled: isDisabled,
      locked: isAttachmentLocked,
      removableRemote: Boolean(props.editingQueued),
      reading: handlers.isReadingAttachments,
      allowStagedVideoPreview,
      onRemoveAttachment: props.onRemoveAttachment,
      onPreviewImage: props.onPreviewAttachmentImage,
      onPreviewVideo: props.onPreviewAttachmentVideo,
      onCopyImageNotice: props.onCopyImageNotice,
    },
    chips: {
      fileMentions,
      skills,
      inlineQuotes,
      quotes,
      goalMode,
      scheduledAtMs,
      compactMode: hasScheduledCompact,
      disabled: isDisabled,
      hasProseMirror: Boolean(createPromptEditor),
      compactForDock,
      onRemoveFileMention: props.onRemoveFileMention,
      onRemoveSkill: props.onRemoveSkill,
      onRemoveInlineQuote: props.onRemoveInlineQuote,
      onRemoveQuote: props.onRemoveQuote,
      onClearAllQuotes: props.onClearAllQuotes,
      onJumpToQuoteSource: props.onJumpToQuoteSource,
      resolveProjectName: (id: string) => projectNameById.get(id) ?? "",
      onExpandCompactQuotes: props.onComposerFocusIntent,
      onClearGoalMode: props.onClearGoalMode,
      onClearScheduledAt: props.onClearScheduledAt,
      onClearCompactMode: props.onClearCompactMode,
    },
    editor: {
      isMainPane: paneId === "main-pane",
      createPromptEditor,
      pmHostRef,
      placeholder,
      // 用户要求：定时发送并使用「压缩」标签后（非禁用/断连提示态），去除编辑区后方的占位描述信息。
      suppressPlaceholder: hasScheduledCompact && !isDisabled,
      compactForDock,
      mobileScrollCollapsed,
      text,
      isDisabled: isPromptDisabled,
      lineCount,
      onTextChange,
      onBlur: props.onComposerBlur,
      onCompositionStart: () => {
        handlers.handleCompositionStart();
        props.onComposerCompositionChange?.(true);
      },
      onCompositionEnd: () => {
        handlers.handleCompositionEnd();
        props.onComposerCompositionChange?.(false);
      },
      onCaretPosChange: handlers.setCaretPos,
      onTextareaKeyDown: handlers.handleTextareaKeyDown,
    },
  };
}

export interface ComposerToolbarLeadingControlsProps {
  readonly props: PromptComposerExtendedProps;
  readonly isDisabled: boolean;
  readonly sending: boolean;
  readonly selectedThreadId?: string | null;
  readonly threadMeta?: Readonly<Record<string, unknown>> | null;
  readonly permissionsSaving: boolean;
}

/** 底部工具栏左侧权限选择按钮与额外前置操作区 */
export function ComposerToolbarLeadingControls({
  props,
  isDisabled,
  sending,
  selectedThreadId,
  threadMeta,
  permissionsSaving,
}: ComposerToolbarLeadingControlsProps) {
  const {
    backend,
    capabilities,
    // 按 v0.1.3 基线还原（UIP-0107 / permissions.js:98）：新建 Codex 会话未显式传入权限时不默认回落 "configured"，由 /api/read/newSessionDefaults 与共享记忆决定（桌面“完全访问”85px、手机纯图标同源着色）。
    permissionMode = backend === "codex" ? (props.creating ? "" : "configured") : backend === "antigravity" && props.creating ? "" : "default",
    isSidePane = false,
  } = props;

  const permissionVisible =
    props.sessionPermissionsSupported !== undefined ? props.sessionPermissionsSupported && !isSidePane : capabilities.canSwitchPermissionMode;
  const permissionControlProps = resolvePromptComposerPermissionSelectProps(props, {
    selectedThreadId,
    threadMeta,
    isDisabled,
    sending,
    permissionsSaving,
  });

  return (
    <>
      {/* 用户要求权限紧邻“+”；小屏折叠为 28×36px 纯图标，侧边与未开启 sessionPermissions 的服务隐藏 */}
      <ComposerPermissionSelect
        backend={backend}
        isSidePane={isSidePane}
        visible={permissionVisible}
        permissionMode={permissionMode}
        supportedModes={props.supportedPermissionModes}
        pendingMode={props.permissionPendingMode}
        effectiveMode={props.permissionEffectiveMode}
        pendingReason={props.permissionPendingReason}
        catalogError={props.permissionCatalogError}
        allowBypass={props.allowBypassPermission}
        {...permissionControlProps}
        onPermissionModeChange={props.onPermissionModeChange}
        onOpenIntent={() => {
          props.onComposerFocusIntent?.();
          props.onPermissionOpenIntent?.();
        }}
      />

      {props.extraLeadingActions}
    </>
  );
}

/** 底部工具栏右侧提示词优化控件 */
export function ComposerToolbarOptimizationControl({
  props,
  isDisabled,
  hasPromptText,
  onUndoPromptOptimization,
}: {
  readonly props: PromptComposerExtendedProps;
  readonly isDisabled: boolean;
  readonly hasPromptText?: boolean;
  readonly onUndoPromptOptimization?: () => void;
}) {
  if (!props.promptOptimization) return null;
  const models = props.models ?? [];
  return (
    <PromptOptimizationControls
      state={props.promptOptimization}
      disabled={isDisabled}
      hasPromptText={hasPromptText ?? props.text.trim().length > 0}
      instances={props.promptOptimizationInstances ?? props.instances}
      models={props.promptOptimizationModels ?? models}
      defaultSystemPrompt={props.promptOptimizationDefaultSystemPrompt}
      onTrigger={props.onTriggerPromptOptimization}
      onCancel={props.onCancelPromptOptimization}
      onUndo={onUndoPromptOptimization ?? props.onUndoPromptOptimization}
      onUpdateSettings={props.onUpdatePromptOptimizationSettings}
      onSaveSettings={props.onSavePromptOptimizationSettings}
    />
  );
}

/** 底部工具栏右侧 Fast 开关 */
export function ComposerToolbarFastToggle({ props, isDisabled }: { readonly props: PromptComposerExtendedProps; readonly isDisabled: boolean }) {
  /* 按 v0.1.3 基线还原（UIP-0109）：透传 evaluateFastModePolicy 判定的 disabled/loading/reason 至桌面与手机共用 Fast 开关 */
  if (!props.fastMode || props.fastMode.visible === false || !props.onToggleFastMode) return null;
  return (
    <FastModeToggle
      enabled={props.fastMode.enabled}
      loading={props.fastMode.loading}
      disabled={isDisabled || props.fastMode.disabled}
      reason={props.fastMode.reason}
      onToggle={props.onToggleFastMode}
    />
  );
}

export function ComposerSendButtonIcon({
  sendControls,
  showStopButton,
  isSteerAction,
}: {
  readonly sendControls: PromptComposerSendControls;
  readonly showStopButton: boolean;
  readonly isSteerAction: boolean;
}) {
  if (sendControls.showSendingSpinner) {
    return <Spinner size={16} data-icon="sessionActive" className="text-primary-fg" />;
  }
  if (showStopButton && sendControls.queuedEditState !== "starting") {
    return <Icon name="stop" size={18} strokeWidth={1.8} />;
  }
  if (isSteerAction) {
    return <Icon name="steer" size={18} strokeWidth={1.8} />;
  }
  return <Icon name="arrowUp" size={18} strokeWidth={1.8} />;
}

export function ComposerHiddenFileInput({
  fileInputRef,
  disabled,
  onChange,
}: {
  readonly fileInputRef: React.RefObject<HTMLInputElement | null>;
  readonly disabled: boolean;
  readonly onChange: React.ChangeEventHandler<HTMLInputElement>;
}) {
  return (
    <>
      {/* Android 原生有按 image/* 单一类型识别的有序图片选择器；保留兼容，桌面额外列出常被漏判的扩展名。（LP-0392 按 6072e9be6 恢复） */}
      <input
        ref={fileInputRef}
        type="file"
        accept={
          typeof window !== "undefined" && (window as { ElvesAndroid?: unknown }).ElvesAndroid
            ? "image/*"
            : "image/*,.apng,.jfif,.jpe,.avif,.bmp,.svg,.ico,.cur"
        }
        multiple
        hidden
        aria-hidden="true"
        disabled={disabled}
        onChange={onChange}
      />
    </>
  );
}

export interface PromptComposerOverlaysProps {
  readonly props: PromptComposerExtendedProps;
  readonly isDisabled: boolean;
  readonly scheduledAtMs: number | null;
  readonly scheduleDialogOpen: boolean;
  readonly onScheduleDialogOpenChange: (open: boolean) => void;
  readonly onConfirmScheduledAt?: (scheduledAtMs: number) => void;
  readonly scheduledDialogFinalFocus?: () => boolean | HTMLElement | null | void;
  readonly inlineQuotePreview: InlineQuotePreviewState | null;
  readonly closeInlineQuotePreview: () => void;
  readonly pmHandleRef: React.RefObject<PromptEditorHandle | null>;
}

/** 输入区外部浮层：ProseMirror 行内引用点击预览浮层 + 定时发送弹窗 */
export function PromptComposerOverlays({
  props,
  isDisabled,
  scheduledAtMs,
  scheduleDialogOpen,
  onScheduleDialogOpenChange,
  onConfirmScheduledAt,
  scheduledDialogFinalFocus,
  inlineQuotePreview,
  closeInlineQuotePreview,
  pmHandleRef,
}: PromptComposerOverlaysProps) {
  return (
    <>
      {/* C-06：ProseMirror 内部 `.inline-quote` 点击预览浮层（联动 `.is-previewing`） */}
      {inlineQuotePreview ? (
        <InlineQuotePreviewPopover
          preview={inlineQuotePreview}
          isDisabled={isDisabled}
          onClose={closeInlineQuotePreview}
          onLocate={
            props.onJumpToQuoteSource
              ? quote =>
                  props.onJumpToQuoteSource?.({
                    id: quote.id,
                    kind: quote.kind === "code" ? "code" : "message",
                    text: quote.text,
                    role: quote.role,
                    sourceMessageId: quote.sourceMessageId,
                    sourceThreadId: quote.sourceThreadId,
                  })
              : undefined
          }
          onRemove={targetId => {
            const removed = pmHandleRef.current?.removeInlineQuoteById?.(targetId);
            if (!removed) props.onRemoveInlineQuote?.(targetId);
            closeInlineQuotePreview();
          }}
        />
      ) : null}

      {props.onSetScheduledAt ? (
        <ScheduledSendDialog
          open={scheduleDialogOpen}
          onOpenChange={onScheduleDialogOpenChange}
          initialAtMs={scheduledAtMs}
          onConfirm={onConfirmScheduledAt ?? props.onSetScheduledAt}
          finalFocus={scheduledDialogFinalFocus}
        />
      ) : null}
    </>
  );
}

/**
 * 底部工具栏（C-10 + C-13 + C-14，严格分区）：
 * `[LEFT: addBtn(30px圆), permissionsBtn]` — `flex-1` — `[RIGHT: optimizeBtn, contextInfoBtn, fastBtn, modelBtn, sendWrap]`
 */
export function ComposerToolbarRow(toolbar: ComposerToolbarRowProps) {
  const {
    props,
    viewModel,
    sendControls,
    goalSupported,
    localFilesDisabled,
    isDisabled,
    sending,
    showStopButton,
    compactForDock,
    onSubmitCurrent,
    onSendButtonPointerDown,
    onCloseAutocompleteMenus,
    selectedThreadId,
    threadMeta,
    permissionsSaving,
    fastSaving,
    onUndoPromptOptimization,
  } = toolbar;
  const { backend, capabilities, tokenUsage = null, contextWindowInfo = null } = props;
  const addMenuGuardSnapshot = buildPromptComposerAddMenuGuardSnapshot(props, {
    selectedThreadId,
    threadMeta,
    goalSupported,
    sending,
    queuedEditState: sendControls.queuedEditState,
    permissionsSaving,
    fastSaving,
  });
  const addMenuBaseProps = buildComposerAddMenuBaseProps(toolbar, addMenuGuardSnapshot);
  const modelMenuBaseProps = buildComposerModelMenuBaseProps(toolbar);

  const isSteerAction = viewModel.sendIconKind === "steer";
  const primaryButtonAction = sendControls.primaryButtonAction;
  const baseActionLabel = viewModel.sendAriaLabel;
  const primaryButtonTitle = sendControls.sendTitleOverride || viewModel.sendTitle;
  // 用户要求：会话编辑区发送按钮在发送中（含同步中）不显示 hover 气泡与原生 title，
  // 仅保留无障碍 aria-label 与上方 .composer-send-status 状态文字；非发送中态（发送/停止/禁用原因等）照常显示。
  const sendTooltipContent = primaryButtonAction === "sending" ? undefined : primaryButtonTitle;

  return (
    <div
      className={cn(
        "composer-toolbar flex flex-nowrap items-center justify-between gap-3 max-[760px]:-ml-[7px] max-[760px]:gap-1.5",
        compactForDock
          ? "mt-[4px]"
          : "mt-[6px] max-[760px]:mt-[var(--composer-toolbar-gap,6px)] [[data-composer-animating=true]_&]:max-[760px]:transition-[margin-top] [[data-composer-animating=true]_&]:max-[760px]:duration-[180ms] [[data-composer-animating=true]_&]:max-[760px]:ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
      )}
    >
      <div className="composer-controls flex min-w-0 flex-1 flex-nowrap items-center gap-2 overflow-hidden max-[760px]:gap-0">
        <ComposerAddMenuButton {...addMenuBaseProps} localFilesDisabled={localFilesDisabled} onCloseAutocompleteMenus={onCloseAutocompleteMenus} />

        <ComposerToolbarLeadingControls
          props={props}
          isDisabled={isDisabled}
          sending={sending}
          selectedThreadId={selectedThreadId}
          threadMeta={threadMeta}
          permissionsSaving={permissionsSaving}
        />

        <div className="min-w-0 flex-1" aria-hidden="true" />

        <ComposerToolbarOptimizationControl
          props={props}
          isDisabled={isDisabled}
          hasPromptText={toolbar.hasPromptText}
          onUndoPromptOptimization={onUndoPromptOptimization}
        />
        <ContextUsageRingButton contextWindowInfo={contextWindowInfo} tokenUsage={tokenUsage} />
        <ComposerToolbarFastToggle props={props} isDisabled={isDisabled} />

        {capabilities.canSwitchModel ? <ComposerModelEffortMenu backend={backend} {...modelMenuBaseProps} /> : null}
      </div>

      <div
        className="composer-send relative flex shrink-0 flex-nowrap items-center"
        onPointerDownCapture={() => {
          if (!sendControls.sendDisabled || showStopButton) return;
          reportComposerSendEventBlocked(props, {
            stage: "toolbar_click",
            reasonCode: sendControls.blockedBy || "send_disabled",
            blockedBy: sendControls.blockedBy,
            threadId: selectedThreadId,
            sending,
            disabled: isDisabled,
          });
        }}
      >
        <span
          role="status"
          aria-live="polite"
          className="composer-send-status pointer-events-none absolute bottom-[calc(100%+6px)] left-1/2 z-[1] -translate-x-1/2 text-[0.78571rem] whitespace-nowrap text-muted empty:hidden"
        >
          {sendControls.effectiveSendStatusText}
        </span>

        {/* 用户明确要求（T-D8）：输入区发送/停止按钮始终保留原中性色，不受自定义按钮色影响；固定 28×28px 圆形。 */}
        <ComposerHoverTooltip content={sendTooltipContent} className="shrink-0">
          <button
            type="button"
            data-role="composer-send-button"
            data-action={primaryButtonAction}
            data-queued-edit-state={sendControls.queuedEditState || undefined}
            aria-label={baseActionLabel}
            title={sendTooltipContent}
            disabled={sendControls.sendDisabled}
            onPointerDown={onSendButtonPointerDown}
            onClick={() => {
              if (showStopButton) props.onStop?.();
              else onSubmitCurrent();
            }}
            style={{ width: `${COMPOSER_SEND_BUTTON_SIZE_PX}px`, height: `${COMPOSER_SEND_BUTTON_SIZE_PX}px` }}
            className={cn(
              "send-button inline-grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-full border-0 p-0 text-[22px] leading-none",
              // 用户要求（2026-12-21）：去除发送/停止圆形按钮 hover 变色，仅保留光标及按下态 --primary-active。
              "bg-primary-bg text-primary-fg active:enabled:bg-primary-active",
              "focus-visible:outline focus-visible:outline-1 focus-visible:outline-focus-ring focus-visible:outline-offset-2",
              "[:root[data-input-modality=pointer]_&]:focus-visible:outline-none",
              "select-none [-webkit-user-select:none]",
              sendControls.showSendingSpinner
                ? "cursor-wait opacity-100 disabled:cursor-wait disabled:opacity-100"
                : "disabled:cursor-not-allowed disabled:opacity-45",
            )}
          >
            <ComposerSendButtonIcon sendControls={sendControls} showStopButton={showStopButton} isSteerAction={isSteerAction} />
          </button>
        </ComposerHoverTooltip>
      </div>
    </div>
  );
}

function areComposerToolbarRowPropsEqual(prev: ComposerToolbarRowProps, next: ComposerToolbarRowProps): boolean {
  return (
    prev.props === next.props &&
    prev.hasPromptText === next.hasPromptText &&
    prev.modelBtnDisabled === next.modelBtnDisabled &&
    prev.modelsLoading === next.modelsLoading &&
    prev.modelLoadError === next.modelLoadError &&
    prev.goalSupported === next.goalSupported &&
    prev.localFilesSupported === next.localFilesSupported &&
    prev.localFilesDisabled === next.localFilesDisabled &&
    prev.imagesDisabled === next.imagesDisabled &&
    prev.isDisabled === next.isDisabled &&
    prev.sending === next.sending &&
    prev.showStopButton === next.showStopButton &&
    prev.hasSubmittableContent === next.hasSubmittableContent &&
    prev.sendDisposition === next.sendDisposition &&
    prev.compactForDock === next.compactForDock &&
    prev.mobileScrollCollapsed === next.mobileScrollCollapsed &&
    prev.selectedThreadId === next.selectedThreadId &&
    prev.threadMeta === next.threadMeta &&
    prev.permissionsSaving === next.permissionsSaving &&
    prev.fastSaving === next.fastSaving &&
    prev.onTriggerAttach === next.onTriggerAttach &&
    prev.onOpenScheduleDialog === next.onOpenScheduleDialog &&
    prev.onSubmitCurrent === next.onSubmitCurrent &&
    prev.onSendButtonPointerDown === next.onSendButtonPointerDown &&
    prev.onRestoreEditorFocus === next.onRestoreEditorFocus &&
    prev.onCloseAutocompleteMenus === next.onCloseAutocompleteMenus &&
    prev.onUndoPromptOptimization === next.onUndoPromptOptimization &&
    prev.viewModel.sendIconKind === next.viewModel.sendIconKind &&
    prev.viewModel.sendAriaLabel === next.viewModel.sendAriaLabel &&
    prev.viewModel.sendTitle === next.viewModel.sendTitle &&
    prev.viewModel.model.nativeChangeState === next.viewModel.model.nativeChangeState &&
    prev.sendControls.primaryButtonAction === next.sendControls.primaryButtonAction &&
    prev.sendControls.queuedEditState === next.sendControls.queuedEditState &&
    prev.sendControls.sendDisabled === next.sendControls.sendDisabled &&
    prev.sendControls.showSendingSpinner === next.sendControls.showSendingSpinner &&
    prev.sendControls.blockedBy === next.sendControls.blockedBy &&
    prev.sendControls.sendTitleOverride === next.sendControls.sendTitleOverride &&
    prev.sendControls.effectiveSendStatusText === next.sendControls.effectiveSendStatusText
  );
}

export const MemoComposerToolbarRow = memo(ComposerToolbarRow, areComposerToolbarRowPropsEqual);
export const MemoComposerHiddenFileInput = memo(ComposerHiddenFileInput);
export const MemoPromptComposerOverlays = memo(PromptComposerOverlays);
