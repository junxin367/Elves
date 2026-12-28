import { cn, showToast } from "@elves/ui";
import { type ChangeEvent, type PointerEvent, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { readModelCatalogForInstance } from "../../protocol/composer/model-catalog";
import { reportComposerSendEventBlocked } from "../../protocol/composer/send-timing";
import { isMainComposerDraftHandleRef, useComposerDraftStore } from "../../stores/composerDraftStore";
import { resolvePromptComposerModelsLoading } from "./composerViewModelHelpers";
import { ComposerAttachmentNote as ComposerAttachmentNoteBase, ComposerAttachmentsBar as ComposerAttachmentsBarBase } from "./ComposerAttachmentsBar";
import { ComposerAutocompleteMenu } from "./ComposerAutocompleteMenu";
import { shouldResetSlashSuppressionForOptimization } from "./ComposerBanners";
import { ComposerBlockedFallback, ComposerEditorSurface, ComposerTopBanners } from "./ComposerBodyParts";
import { ComposerChipsBar as ComposerChipsBarBase } from "./ComposerChipsBar";
import { ComposerFooterBar as ComposerFooterBarBase } from "./ComposerFooterBar";
import {
  MemoComposerHiddenFileInput,
  MemoComposerToolbarRow,
  MemoPromptComposerOverlays,
  buildComposerFormSurfaceProps,
  buildComposerToolbarRowProps,
} from "./PromptComposerControls";
import { usePromptComposerEditorRuntime, usePromptComposerSubmitAction, usePromptComposerViewState } from "./PromptComposerParts";
import type { PromptComposerSendControls } from "./promptComposerGuards";
import {
  type ComposerApprovalFocusPromptLike,
  type PromptComposerExtendedProps,
  createWrappedProjectChangeHandler,
  handleComposerFileMentionChipOpen,
  handleComposerFormFocusIn,
  handleComposerFormPointerDown,
  handleComposerSendButtonPointerDown,
  handleComposerSkillChipOpen,
  handlePromptComposerFormSubmit,
  refreshMountedPromptFileMentionDisplays,
  resolvePromptComposerNoticeHandler,
} from "./promptComposerModel";
import type { PromptEditorHandle } from "./promptComposerTypes";
import {
  computePlainSelectionRangeFromPmState,
  computeScheduledPromptSpaceShift,
  registerProseMirrorPasteHandler,
  registerPromptFileMentionHostContext,
  resolveScheduledDialogFinalFocus,
  syncComposerAutocompleteAria,
  syncPromptSelectionAfterGoalBadge,
} from "./prosemirrorPromptBridge";
import { usePromptComposerHandlers } from "./usePromptComposerHandlers";
import {
  resolveComposerPromptAriaLabel,
  serializePromptDocSignature,
  usePromptComposerSubmission,
  useProseMirrorInlineChipClicks,
} from "./usePromptComposerLifecycle";

export { serializePromptDocSignature, shouldResetSlashSuppressionForOptimization };
export {
  type PromptComposerPreSubmitGuardInput,
  type PromptComposerPreSubmitGuardResult,
  type PromptComposerSendControls,
  type PromptComposerSendControlsInput,
  type PromptFocusSnapshotContextKey,
  type PromptFocusSnapshotControllerOptions,
  type PromptFocusSnapshotDocLike,
  type PromptFocusSnapshotElement,
  type PromptFocusSnapshotWinLike,
  createPromptFocusSnapshotController,
  evaluatePromptComposerPreSubmitGuard,
  resolvePromptComposerSendControls,
} from "./promptComposerGuards";
export {
  COMPOSER_APPROVAL_CONTROL_BTN_SELECTOR,
  COMPOSER_APPROVAL_EXEMPT_SELECTOR,
  COMPOSER_BLANK_SURFACE_EXCLUDE_SELECTOR,
  type ComposerApprovalFocusContext,
  type ComposerApprovalFocusPromptLike,
  type ComposerApprovalFocusTargetLike,
  buildPromptComposerAddMenuGuardSnapshot,
  expandComposerFromApprovalTarget,
  handleComposerFileMentionChipOpen,
  handleComposerFormFocusIn,
  handleComposerFormPointerDown,
  handleComposerProjectSelection,
  handleComposerSendButtonPointerDown,
  handleComposerSkillChipOpen,
  handlePromptComposerFormSubmit,
  refreshMountedPromptFileMentionDisplays,
  resolvePromptComposerNoticeHandler,
  resolvePromptComposerPermissionSelectProps,
  resolvePromptComposerThreadId,
} from "./promptComposerModel";
export type {
  PromptComposerFastModeState,
  PromptComposerProps,
  PromptEditorBridge,
  PromptEditorDocSnapshot,
  PromptEditorHandle,
  PromptEditorMountOptions,
  PromptSubmitPayload,
} from "./promptComposerTypes";

/** 绑定 ProseMirror 宿主上下文、粘贴拦截、行内芯片点击、ARIA 同步、placeholder 就地更新与新建项目刷新事件 */
function usePromptComposerHostEffects(params: {
  readonly props: PromptComposerExtendedProps;
  readonly outerProps: PromptComposerExtendedProps;
  readonly placeholder: string;
  readonly selectedThreadId: string | null;
  readonly projectNameById: ReadonlyMap<string, string>;
  readonly isPromptDisabled: boolean;
  readonly pmMounted: boolean;
  readonly pmHostRef: React.RefObject<HTMLDivElement | null>;
  readonly pmHandleRef: React.RefObject<PromptEditorHandle | null>;
  readonly composerContainerRef: React.RefObject<HTMLFormElement | null>;
  readonly effectiveOnNotice?: (message: string, isError?: boolean) => void;
  readonly closeAutocompleteMenus: () => void;
  readonly closeFileMentionMenu: () => void;
  readonly handlers: ReturnType<typeof usePromptComposerHandlers>;
  readonly sendControls: PromptComposerSendControls;
  readonly resolvePromptEditorEl: () => (HTMLElement & ComposerApprovalFocusPromptLike) | null;
  readonly onOpenScheduleDialog: () => void;
}) {
  const {
    props,
    outerProps,
    placeholder,
    selectedThreadId,
    projectNameById,
    isPromptDisabled,
    pmMounted,
    pmHostRef,
    pmHandleRef,
    composerContainerRef,
    effectiveOnNotice,
    closeAutocompleteMenus,
    closeFileMentionMenu,
    handlers,
    sendControls,
    resolvePromptEditorEl,
    onOpenScheduleDialog,
  } = params;

  // placeholder 变更时就地更新 dataset.placeholder，严禁触发编辑器重建
  useEffect(() => {
    const host = pmHostRef.current;
    if (!host) return;
    host.dataset.placeholder = placeholder;
  }, [placeholder, pmHostRef]);

  // 按 6072e9be6 恢复（LP-0475）：旧位置 assets/harness/features/composer/composer-quotes-mentions.js:187-254
  // 将输入区活动目标、项目 ID、审批紧凑态展开、关闭 @ 菜单与错误通知绑定至 ProseMirror 宿主，供外部 insertFileMention 统一复用。
  const fileMentionCtxRef = useRef({
    hasTarget: Boolean(props.creating || selectedThreadId),
    creating: Boolean(props.creating),
    selectedProjectId: props.selectedProjectId ?? "",
    onComposerFocusIntent: props.onComposerFocusIntent,
    closeFileMentionMenu,
  });
  fileMentionCtxRef.current = {
    hasTarget: Boolean(props.creating || selectedThreadId),
    creating: Boolean(props.creating),
    selectedProjectId: props.selectedProjectId ?? "",
    onComposerFocusIntent: props.onComposerFocusIntent,
    closeFileMentionMenu,
  };
  useEffect(() => {
    return registerPromptFileMentionHostContext(pmHostRef.current, {
      hasTarget: () => fileMentionCtxRef.current.hasTarget,
      isCreating: () => fileMentionCtxRef.current.creating,
      getCurrentProjectId: () => fileMentionCtxRef.current.selectedProjectId,
      expandApproval: () => fileMentionCtxRef.current.onComposerFocusIntent?.(),
      closeFileMentionMenu: () => fileMentionCtxRef.current.closeFileMentionMenu(),
      notify: (message, isError) => {
        showToast(message, { variant: isError ? "error" : "info" });
      },
    });
  }, [pmHostRef, pmMounted]);

  // 按 6072e9be6 恢复（LP-0218）：在 ProseMirror 宿主注册 paste 处理器，使编辑器内粘贴先于默认纯文本粘贴解析 Codex Skill / 行内芯片与附件。
  useEffect(() => {
    return registerProseMirrorPasteHandler(pmHostRef.current, handlers.handleRawPaste);
  }, [handlers.handleRawPaste, pmHostRef, pmMounted]);

  const handleSkillChipOpen = useCallback(
    (rawPath: string) => {
      handleComposerSkillChipOpen(rawPath, {
        hasWorkspace: Boolean((!props.creating && selectedThreadId) || (props.creating && props.selectedProjectId)),
        closeAutocompleteMenus,
        onNotice: effectiveOnNotice,
        onOpenSkillFile: props.onOpenSkillFile,
        onOpenFileMention: props.onOpenFileMention,
      });
    },
    [closeAutocompleteMenus, effectiveOnNotice, props.creating, props.onOpenFileMention, props.onOpenSkillFile, props.selectedProjectId, selectedThreadId],
  );

  const handleFileMentionChipOpen = useCallback(
    (rawPath: string, chipOpts?: { readonly isDir?: boolean; readonly projectId?: string }) => {
      handleComposerFileMentionChipOpen(rawPath, chipOpts, {
        hasThread: Boolean(!props.creating && selectedThreadId),
        creating: props.creating === true,
        selectedProjectId: props.selectedProjectId,
        resolveProjectName: id => projectNameById.get(id) ?? "",
        closeAutocompleteMenus,
        onNotice: effectiveOnNotice,
        onOpenFileMention: props.onOpenFileMention,
      });
    },
    [closeAutocompleteMenus, effectiveOnNotice, projectNameById, props.creating, props.onOpenFileMention, props.selectedProjectId, selectedThreadId],
  );

  const { inlineQuotePreview, closeInlineQuotePreview } = useProseMirrorInlineChipClicks({
    pmHostRef,
    pmMounted,
    isDisabled: isPromptDisabled,
    connected: props.connected ?? true,
    inlineQuotes: props.inlineQuotes ?? [],
    onOpenScheduleDialog,
    onOpenSkillFile: handleSkillChipOpen,
    onOpenFileMention: handleFileMentionChipOpen,
    onNotice: effectiveOnNotice,
  });

  // 按 6072e9be6 恢复（LP-0473）：旧位置 assets/harness/features/composer/new-chat.js:63,72,90；
  // 新建态切换项目/实例时关闭行内引用预览，并响应 elves:refresh-file-mentions 与项目变更刷新行内 @file 显示。
  useEffect(() => {
    closeInlineQuotePreview();
  }, [closeInlineQuotePreview, props.selectedInstanceId, props.selectedProjectId]);

  useEffect(() => {
    if (!pmMounted) return;
    if (props.creating) {
      refreshMountedPromptFileMentionDisplays(pmHostRef.current, pmHandleRef.current);
    }
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onRefreshFileMentions = () => {
      refreshMountedPromptFileMentionDisplays(pmHostRef.current, pmHandleRef.current);
    };
    window.addEventListener("elves:refresh-file-mentions", onRefreshFileMentions);
    return () => {
      window.removeEventListener("elves:refresh-file-mentions", onRefreshFileMentions);
    };
  }, [pmHandleRef, pmHostRef, pmMounted, props.creating, props.selectedProjectId]);

  const handleWrappedProjectChange = useCallback(
    (nextProjectId: string | null) => createWrappedProjectChangeHandler(outerProps, closeInlineQuotePreview)(nextProjectId),
    [closeInlineQuotePreview, outerProps],
  );

  const handleSendButtonPointerDown = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      const editorEl = resolvePromptEditorEl();
      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      const isEditorFocused = Boolean(editorEl && activeEl && (activeEl === editorEl || editorEl.contains?.(activeEl)));
      handleComposerSendButtonPointerDown(event, {
        primaryButtonAction: sendControls.primaryButtonAction,
        isEditorFocused,
      });
    },
    [resolvePromptEditorEl, sendControls.primaryButtonAction],
  );

  // W-30 + LP-0467：在编辑器真实输入节点维护组合框 ARIA 及主/侧边动态无障碍标签（resolveComposerPromptAriaLabel）
  useEffect(() => {
    const container = composerContainerRef.current;
    if (!container) return;
    const editorEl =
      pmHostRef.current?.querySelector<HTMLElement>('[contenteditable="true"]') ??
      pmHostRef.current ??
      container.querySelector<HTMLElement>('[data-role="prompt-textarea"]');
    if (editorEl) {
      editorEl.setAttribute("aria-label", resolveComposerPromptAriaLabel(props.isSidePane === true));
    }
    syncComposerAutocompleteAria(editorEl, {
      expanded: Boolean(handlers.activeTriggerQuery),
      menuId: handlers.autocompleteMenuId,
      activeOptionId: handlers.activeAutocompleteOptionId,
    });
  }, [
    composerContainerRef,
    handlers.activeAutocompleteOptionId,
    handlers.activeTriggerQuery,
    handlers.autocompleteMenuId,
    pmHostRef,
    pmMounted,
    props.isSidePane,
  ]);

  return { inlineQuotePreview, closeInlineQuotePreview, handleWrappedProjectChange, handleSendButtonPointerDown };
}

/**
 * 核心提示词输入区（C-01 ~ C-17 + S4 + S6，严格对齐 6072e9be6）：
 * - `.composer-anchor` 去掉多余 `gap-1.5`，使上方新建会话选择条 / `.composer-context`（`-mb-[1px]`）与 `form.composer` 顶部 1px 无缝叠合；
 * - `form.composer` 为 `rounded-[18px] border border-line bg-composer p-[6px] shadow-[0_2px_8px_#00000004]`，聚焦不变边框色；
 * - 接入 `has-background-tasks` 光晕、`composer-image-dragover` 内缩虚线框、`is-compact-for-approval` 紧凑态与 `is-mobile-scroll-collapsed`；
 * - 外置底栏（ComposerFooterBar）绝对定位在 `.composer-anchor` 底部外侧 `top-full h-[20px]`，复用 `.composer-area` 既有 20px 底边距。
 */
/**
 * 汇总输入区附件提示行文案（LP-0114 / LP-0394 / LP-0485）：
 * 当处于非统一暂存的不支持原图态且 useStagedImageAutoInline 已产出详细失败/降级原因时，
 * 必须以详细降级说明覆盖 composerViewModel 的通用兜底提示。
 */
export function resolveEffectiveComposerAttachmentNote(params: {
  readonly unsupportedFiles: boolean;
  readonly adaptingStagedImages: boolean;
  readonly unsupportedStagedImages: boolean;
  readonly viewModelAttachmentNote: string;
  readonly stagedDowngradeNote: string;
}): string {
  if (!params.unsupportedFiles && !params.adaptingStagedImages && params.unsupportedStagedImages && params.stagedDowngradeNote) {
    return params.stagedDowngradeNote;
  }
  return params.viewModelAttachmentNote || params.stagedDowngradeNote;
}

export { resolvePromptComposerModelsLoading };

const MemoComposerTopBanners = memo(ComposerTopBanners);
const ComposerAttachmentsBar = memo(ComposerAttachmentsBarBase);
const ComposerChipsBar = memo(ComposerChipsBarBase);
const ComposerAttachmentNote = memo(ComposerAttachmentNoteBase);
const ComposerFooterBar = memo(ComposerFooterBarBase);
const MemoComposerAutocompleteMenu = memo(ComposerAutocompleteMenu, (prev, next) => {
  if (!prev.activeQuery && !next.activeQuery) return true;
  return (
    prev.menuId === next.menuId &&
    prev.activeQuery === next.activeQuery &&
    prev.slashItems === next.slashItems &&
    prev.selectedSkills === next.selectedSkills &&
    prev.workspaceFiles === next.workspaceFiles &&
    prev.activeIndex === next.activeIndex &&
    prev.onActiveIndexChange === next.onActiveIndexChange &&
    prev.onSelectSlashItem === next.onSelectSlashItem &&
    prev.onSelectFileMention === next.onSelectFileMention &&
    prev.loadingFiles === next.loadingFiles &&
    prev.loadingSkills === next.loadingSkills &&
    prev.slashErrorMessage === next.slashErrorMessage &&
    prev.hasProject === next.hasProject
  );
});

export function PromptComposer(outerProps: PromptComposerExtendedProps) {
  const isMainDraftStoreBacked = isMainComposerDraftHandleRef(outerProps.editorHandleRef);
  const storeDraft = useComposerDraftStore(state => (isMainDraftStoreBacked ? state.draft : null));
  const props = useMemo<PromptComposerExtendedProps>(() => {
    if (!storeDraft) return outerProps;
    return {
      ...outerProps,
      text: storeDraft.text,
      fileMentions: storeDraft.fileMentions,
      skills: storeDraft.skills,
      inlineQuotes: storeDraft.inlineQuotes,
      quotes: storeDraft.quotes,
      attachments: storeDraft.attachments,
      goalMode: Boolean(storeDraft.goalMode),
      scheduledAtMs: storeDraft.scheduledAtMs,
      compactMode: Boolean(storeDraft.scheduledAtMs && storeDraft.compactMode),
    };
  }, [outerProps, storeDraft]);
  const toolbarContextProps = useMemo<PromptComposerExtendedProps>(() => {
    if (!isMainDraftStoreBacked) return outerProps;
    return {
      ...outerProps,
      goalMode: Boolean(props.goalMode),
      scheduledAtMs: props.scheduledAtMs ?? null,
      compactMode: Boolean(props.scheduledAtMs && props.compactMode),
    };
  }, [isMainDraftStoreBacked, outerProps, props.compactMode, props.goalMode, props.scheduledAtMs]);

  const {
    paneId,
    backend,
    capabilities,
    text,
    onTextChange,
    fileMentions = [],
    skills = [],
    inlineQuotes = [],
    attachments = [],
    stagedImageDowngradeNote = "",
    scheduledAtMs = null,
    sendShortcut = "ctrl_enter",
    compactForDock = false,
    mobileScrollCollapsed = false,
  } = props;

  const composerContainerRef = useRef<HTMLFormElement | null>(null);
  const pmHostRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recentFormPointerAtRef = useRef<number>(0);
  const pointerExpandedCompactSummaryRef = useRef<boolean>(false);
  const isDisposedRef = useRef<boolean>(false);
  const [scheduleDialogOpen, setScheduleDialogOpen] = useState(false);
  const scheduleDialogTriggerRef = useRef<HTMLElement | null>(null);
  const scheduleDialogSelectionRef = useRef<{ readonly start: number; readonly end: number; readonly confirmed: boolean } | null>(null);

  useEffect(() => {
    isDisposedRef.current = false;
    return () => {
      isDisposedRef.current = true;
    };
  }, []);

  const submission = usePromptComposerSubmission(props);
  const { isPromptDisabled, isDisabled, sendDisposition, hasSubmittableContent, isComposerEmpty, lineCount } = submission;

  const viewState = usePromptComposerViewState(props, hasSubmittableContent);
  const { placeholder, projectNameById } = viewState;
  const paneCatalog = readModelCatalogForInstance(props.selectedInstanceId || null);
  const modelLoadError = typeof paneCatalog?.error === "string" ? paneCatalog.error : "";
  const modelsLoading = resolvePromptComposerModelsLoading({
    modelsCount: props.models?.length ?? 0,
    paneCatalog,
    modelLoadError,
    hasTarget: Boolean(props.selectedInstanceId || props.backend),
  });

  const { effectiveFastSaving, effectivePermissionsSaving, quoteConflictReason, sendControls, handleSubmitCurrentPrompt } = usePromptComposerSubmitAction({
    props,
    viewState,
    isDisabled,
    isPromptDisabled,
    hasSubmittableContent,
    sendDisposition,
    submitCurrentPrompt: submission.submitCurrentPrompt,
  });

  const isAttachmentLocked = sendControls.attachmentsLocked;
  // 按 6072e9be6 恢复（LP-0474）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:142-172，将提示回调接入粘贴与右键粘贴链路。
  const effectiveOnNotice = resolvePromptComposerNoticeHandler(props);
  const effectiveDraftTargetKey = props.isSidePane ? (props.paneId ?? "side") : props.creating ? "$new" : (viewState.selectedThreadId ?? "");
  // 用户要求（2026-12-22）：复制粘贴目标/定时标记须受当前会话能力及引用互斥约束。
  const allowGoalBadge = Boolean(viewState.goalSupported && (!props.isSidePane || capabilities.canUseGoalAndSchedule) && !props.goalDisabledReason);
  const allowScheduledBadge = Boolean(
    !props.creating &&
      (!props.isSidePane || capabilities.canUseGoalAndSchedule) &&
      props.onSetScheduledAt &&
      (props.supportsScheduled !== undefined ? props.supportsScheduled === true : capabilities.canUseGoalAndSchedule),
  );
  const allowCompactBadge = Boolean(allowScheduledBadge && props.canCompact !== false && props.onToggleCompactMode);
  const canScheduledCompact = Boolean(props.canCompact !== false && !props.scheduledCompactionDisabled && props.onToggleCompactMode);
  const hasTopQuotes = Boolean((props.quotes?.length ?? 0) > 0);
  const handlers = usePromptComposerHandlers({
    paneId,
    draftTargetKey: effectiveDraftTargetKey,
    backend,
    text,
    onTextChange,
    isDisabled,
    isPromptDisabled,
    canManageAttachments: capabilities.canManageAttachments,
    unifiedStagedInputs: viewState.effectiveUnifiedStagedInputs,
    allowFileInputs: viewState.allowFileInputs,
    allowDesktopImages: viewState.allowDesktopImages,
    canReadDesktopImages: viewState.canReadDesktopImages,
    editingLocked: isAttachmentLocked,
    skills,
    fileMentions,
    inlineQuotes,
    allowGoalBadge,
    allowScheduledBadge,
    allowCompactBadge,
    canScheduledCompact,
    scheduledAtMs,
    hasTopQuotes,
    onSetGoalMode: next => {
      if (!next) props.onClearGoalMode?.();
      else if (!props.goalMode) props.onToggleGoalMode?.();
    },
    onSetScheduledAt: props.onSetScheduledAt,
    onSetCompactMode: next => {
      if (!next) props.onClearCompactMode?.();
      else if (!props.compactMode) props.onToggleCompactMode?.();
    },
    attachments,
    onAddAttachments: props.onAddAttachments,
    onRemoveAttachment: props.onRemoveAttachment,
    slashItems: props.slashItems ?? [],
    workspaceFiles: props.workspaceFiles ?? [],
    onSearchWorkspaceFiles: props.onSearchWorkspaceFiles,
    onExecuteSlashCommand: props.onExecuteSlashCommand,
    onSelectSkillItem: props.onSelectSkillItem,
    onSelectFileMentionItem: props.onSelectFileMentionItem,
    onNotice: effectiveOnNotice,
    sendShortcut,
    blockedBy: sendControls.blockedBy,
    quoteConflictReason,
    sendDisabled: sendControls.sendDisabled,
    primaryButtonAction: sendControls.primaryButtonAction,
    hasInput: hasSubmittableContent || props.editingQueued === true,
    pmHostRef,
    onSubmit: handleSubmitCurrentPrompt,
    onRecallLastQueuedMessage: props.onRecallLastQueuedMessage,
    editingQueued: props.editingQueued,
    onUndoQueuedEdit: props.onUndoQueuedEdit,
    isComposerEmpty,
    fileInputRef,
  });

  const runtime = usePromptComposerEditorRuntime({
    props,
    placeholder,
    projectNameById,
    currentDocSnapshot: submission.currentDocSnapshot,
    currentDocSignature: submission.currentDocSignature,
    isPromptDisabled,
    compactForDock,
    allowGoalBadge,
    allowScheduledBadge,
    allowCompactBadge,
    hasTopQuotes,
    sendControls,
    handlers,
    effectiveOnNotice,
    handleSubmitCurrentPrompt,
    pmHostRef,
    composerContainerRef,
    isDisposedRef,
    recentFormPointerAtRef,
    pointerExpandedCompactSummaryRef,
  });

  // 对齐基线 6072e9be6（scheduled-message.js:229-230,282-284 & session-aux-controller.js:180,222-223）：
  // 打开定时发送弹窗前快照触发源与原编辑区选区（避免日期输入框接管焦点后丢失选区）。
  const handleOpenScheduleDialog = useCallback(() => {
    if (!props.onSetScheduledAt) return;
    const doc = typeof document !== "undefined" ? document : null;
    scheduleDialogTriggerRef.current = (doc?.activeElement as HTMLElement | null) ?? null;
    const handle = runtime.pmHandleRef.current;
    const fallbackLen = (props.text ?? "").length;
    const editorEl = runtime.resolvePromptEditorEl();
    const pmState = (handle?.view as { readonly state?: unknown } | undefined)?.state;
    const range = pmState
      ? computePlainSelectionRangeFromPmState(pmState, fallbackLen)
      : editorEl && typeof (editorEl as unknown as HTMLTextAreaElement).selectionStart === "number"
        ? {
            start: (editorEl as unknown as HTMLTextAreaElement).selectionStart,
            end: (editorEl as unknown as HTMLTextAreaElement).selectionEnd ?? (editorEl as unknown as HTMLTextAreaElement).selectionStart,
            empty: (editorEl as unknown as HTMLTextAreaElement).selectionStart === (editorEl as unknown as HTMLTextAreaElement).selectionEnd,
          }
        : { start: fallbackLen, end: fallbackLen, empty: true };
    scheduleDialogSelectionRef.current = { start: range.start, end: range.end, confirmed: false };
    setScheduleDialogOpen(true);
  }, [props.onSetScheduledAt, props.text, runtime]);

  // 对齐基线 6072e9be6（scheduled-message.js:242-254 & session-aux-controller.js:194-209）：
  // 确认定时时间时同步按前导空格规则后移保存的选区偏移，并标记关闭后走 user-edit 主动回焦。
  const confirmScheduledAtRaw = useCallback(
    (nextMs: number) => {
      const liveSnap = runtime.pmHandleRef.current?.getSnapshot?.();
      const shift = computeScheduledPromptSpaceShift(
        {
          text: liveSnap ? liveSnap.text : (props.text ?? ""),
          skills: liveSnap ? liveSnap.skills : (props.skills ?? []),
          fileMentions: liveSnap ? liveSnap.fileMentions : (props.fileMentions ?? []),
          inlineQuotes: liveSnap ? liveSnap.inlineQuotes : (props.inlineQuotes ?? []),
          goalMode: false,
        },
        nextMs,
      );
      const saved = scheduleDialogSelectionRef.current;
      const fallbackLen = (liveSnap ? liveSnap.text : (props.text ?? "")).length;
      const start = (saved ? saved.start : fallbackLen) + shift;
      const end = (saved ? saved.end : fallbackLen) + shift;
      scheduleDialogSelectionRef.current = { start, end, confirmed: true };
      props.onSetScheduledAt?.(nextMs);
    },
    [props, runtime],
  );

  // 对齐基线 6072e9be6（scheduled-message.js:255-279 & session-aux-controller.js:210-219）：
  // 确认保存返回 false 并按 user-edit 展开审批紧凑态、同步还原光标与 DOM 选区；取消关闭仅在非紧凑态回焦原触发源。
  const scheduledDialogFinalFocusRaw = useCallback((): boolean | HTMLElement | null => {
    const saved = scheduleDialogSelectionRef.current;
    const trigger = scheduleDialogTriggerRef.current;
    scheduleDialogSelectionRef.current = null;
    scheduleDialogTriggerRef.current = null;
    const editorEl = runtime.resolvePromptEditorEl();
    const inCompactApproval = Boolean(compactForDock || editorEl?.closest?.(".composer.is-compact-for-approval"));
    if (saved?.confirmed) {
      let restoredSelection = false;
      const applyRestore = (isRetry: boolean) => {
        if (isDisposedRef.current || isPromptDisabled) return;
        const liveEditorEl = runtime.resolvePromptEditorEl();
        if (isRetry && restoredSelection && typeof document !== "undefined") {
          const active = document.activeElement;
          const focusedInEditor = Boolean(liveEditorEl) && (active === liveEditorEl || Boolean(active && liveEditorEl?.contains?.(active)));
          if (focusedInEditor) return;
        }
        if (liveEditorEl) liveEditorEl._authorizedEditFocusAt = Date.now();
        const pmHost = pmHostRef.current as (HTMLDivElement & ComposerApprovalFocusPromptLike) | null;
        if (pmHost && pmHost !== liveEditorEl) pmHost._authorizedEditFocusAt = Date.now();
        if (compactForDock || liveEditorEl?.closest?.(".composer.is-compact-for-approval")) {
          props.onComposerFocusIntent?.();
        }
        const handle = runtime.pmHandleRef.current;
        if (handle && syncPromptSelectionAfterGoalBadge(handle, { plainOffset: saved.start, endOffset: saved.end, forceFocus: true })) {
          restoredSelection = true;
          return;
        }
        if (liveEditorEl) {
          liveEditorEl.focus?.({ preventScroll: true });
          if (typeof (liveEditorEl as unknown as HTMLTextAreaElement).setSelectionRange === "function") {
            (liveEditorEl as unknown as HTMLTextAreaElement).setSelectionRange(saved.start, saved.end);
          }
          restoredSelection = true;
        }
      };
      queueMicrotask(() => applyRestore(false));
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => applyRestore(true));
      }
      return false;
    }
    return resolveScheduledDialogFinalFocus({
      confirmed: false,
      trigger,
      editorEl,
      inCompactApproval,
    });
  }, [compactForDock, isPromptDisabled, props, runtime]);

  const { inlineQuotePreview, closeInlineQuotePreview, handleWrappedProjectChange, handleSendButtonPointerDown } = usePromptComposerHostEffects({
    props,
    outerProps,
    placeholder,
    selectedThreadId: viewState.selectedThreadId,
    projectNameById,
    isPromptDisabled,
    pmMounted: runtime.pmMounted,
    pmHostRef,
    pmHandleRef: runtime.pmHandleRef,
    composerContainerRef,
    effectiveOnNotice,
    closeAutocompleteMenus: runtime.closeAutocompleteMenus,
    closeFileMentionMenu: runtime.closeFileMentionMenu,
    handlers,
    sendControls,
    resolvePromptEditorEl: runtime.resolvePromptEditorEl,
    onOpenScheduleDialog: handleOpenScheduleDialog,
  });

  const latestActionsRef = useRef({
    handleTriggerAttach: handlers.handleTriggerAttach,
    handleFileInputChange: handlers.handleFileInputChange,
    handleOpenScheduleDialog,
    confirmScheduledAtRaw,
    scheduledDialogFinalFocusRaw,
    handleSubmitCurrentPrompt,
    handleSendButtonPointerDown,
    restoreEditorFocus: runtime.restoreEditorFocus,
    closeAutocompleteMenus: runtime.closeAutocompleteMenus,
    resetSlashSuppression: handlers.resetSlashSuppression,
    onUndoPromptOptimization: outerProps.onUndoPromptOptimization,
  });
  useLayoutEffect(() => {
    latestActionsRef.current = {
      handleTriggerAttach: handlers.handleTriggerAttach,
      handleFileInputChange: handlers.handleFileInputChange,
      handleOpenScheduleDialog,
      confirmScheduledAtRaw,
      scheduledDialogFinalFocusRaw,
      handleSubmitCurrentPrompt,
      handleSendButtonPointerDown,
      restoreEditorFocus: runtime.restoreEditorFocus,
      closeAutocompleteMenus: runtime.closeAutocompleteMenus,
      resetSlashSuppression: handlers.resetSlashSuppression,
      onUndoPromptOptimization: outerProps.onUndoPromptOptimization,
    };
  });
  const stableTriggerAttach = useCallback(() => {
    void latestActionsRef.current.handleTriggerAttach();
  }, []);
  const stableFileInputChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    latestActionsRef.current.handleFileInputChange(event);
  }, []);
  const stableOpenScheduleDialog = useCallback(() => {
    latestActionsRef.current.handleOpenScheduleDialog();
  }, []);
  const handleConfirmScheduledAt = useCallback((nextMs: number) => {
    latestActionsRef.current.confirmScheduledAtRaw(nextMs);
  }, []);
  const handleScheduledDialogFinalFocus = useCallback(() => latestActionsRef.current.scheduledDialogFinalFocusRaw(), []);
  const stableSubmitCurrentPrompt = useCallback((options?: { readonly sendModeOverride?: "steer" }) => {
    latestActionsRef.current.handleSubmitCurrentPrompt(options);
  }, []);
  const stableSendButtonPointerDown = useCallback((event: PointerEvent<HTMLButtonElement>) => {
    latestActionsRef.current.handleSendButtonPointerDown(event);
  }, []);
  const stableRestoreEditorFocus = useCallback(() => {
    latestActionsRef.current.restoreEditorFocus();
  }, []);
  const stableCloseAutocompleteMenus = useCallback(() => {
    latestActionsRef.current.closeAutocompleteMenus();
  }, []);
  const stableUndoPromptOptimization = useCallback(() => {
    latestActionsRef.current.resetSlashSuppression();
    latestActionsRef.current.onUndoPromptOptimization?.();
  }, []);
  const resolveProjectName = useCallback((id: string) => projectNameById.get(id) ?? "", [projectNameById]);

  const topBannerProps = useMemo(
    () => (outerProps.onProjectChange ? { ...outerProps, onProjectChange: handleWrappedProjectChange } : outerProps),
    [handleWrappedProjectChange, outerProps],
  );
  const surfaceProps = buildComposerFormSurfaceProps({
    props,
    handlers,
    isDisabled,
    isPromptDisabled,
    isAttachmentLocked,
    allowStagedVideoPreview: viewState.allowStagedVideoPreview,
    projectNameById,
    pmHostRef,
    placeholder,
    compactForDock,
    mobileScrollCollapsed,
    lineCount,
  });
  const toolbarRowProps = buildComposerToolbarRowProps({
    props: toolbarContextProps,
    hasPromptText: text.trim().length > 0,
    viewState,
    sendControls,
    modelsLoading,
    modelLoadError,
    isDisabled,
    hasSubmittableContent,
    sendDisposition,
    compactForDock,
    mobileScrollCollapsed,
    handlers,
    onOpenScheduleDialog: stableOpenScheduleDialog,
    onSubmitCurrent: stableSubmitCurrentPrompt,
    onSendButtonPointerDown: stableSendButtonPointerDown,
    onRestoreEditorFocus: stableRestoreEditorFocus,
    onCloseAutocompleteMenus: stableCloseAutocompleteMenus,
    permissionsSaving: effectivePermissionsSaving,
    fastSaving: effectiveFastSaving,
  });
  const showBgTaskGlow = Boolean(viewState.effectiveHasBackgroundTasks && !props.creating);

  if (props.sideExpiredMode || props.externalWriter) {
    return <ComposerBlockedFallback props={props} />;
  }

  return (
    <div className="composer-anchor relative flex w-full min-w-0 flex-col">
      <MemoComposerTopBanners props={topBannerProps} isDisabled={isDisabled} />

      <form
        ref={composerContainerRef}
        data-role="prompt-composer"
        data-editor-engine={runtime.pmMounted ? "prosemirror" : "textarea-fallback"}
        data-compact-for-dock={compactForDock ? "true" : "false"}
        data-send-disposition={sendDisposition}
        data-background-tasks={showBgTaskGlow ? "active" : "idle"}
        onSubmit={event => {
          const isRo = Boolean(capabilities.readOnly || props.readOnly === true);
          if (isRo) reportComposerSendEventBlocked(props, { stage: "form_submit", reasonCode: "read_only", threadId: viewState.selectedThreadId });
          handlePromptComposerFormSubmit(event, {
            readOnly: isRo,
            primaryButtonAction: sendControls.primaryButtonAction,
            onStop: props.onStop,
            onSubmit: handleSubmitCurrentPrompt,
          });
        }}
        onDragOver={event => {
          if (isDisabled || !capabilities.canManageAttachments) return;
          event.preventDefault();
          handlers.setDragOver(true);
        }}
        onDragLeave={() => handlers.setDragOver(false)}
        onDrop={handlers.handleDrop}
        onPaste={handlers.handlePaste}
        onPointerDown={event => handleComposerFormPointerDown(event, runtime.approvalFocusContext)}
        onFocus={event => {
          handleComposerFormFocusIn(event, runtime.approvalFocusContext);
        }}
        className={cn(
          // 按 v0.1.3 基线还原（UIP-0195，baseline-src style.css:1139）：移除 Tailwind ease-out 覆写（cubic-bezier(0,0,0.2,1)），沿用 motion-conversation.css .composer 的 border-color 200ms ease-out, box-shadow 200ms ease-out（含 prefers-reduced-motion 禁用，桌面与手机共用）。
          "composer relative flex w-full min-w-0 flex-col rounded-[18px] border border-line bg-composer p-[6px] text-fg shadow-[0_2px_8px_#00000004]",
          showBgTaskGlow && "has-background-tasks",
          handlers.dragOver && "composer-image-dragover",
          compactForDock && "is-compact-for-approval",
          mobileScrollCollapsed && "is-mobile-scroll-collapsed",
          props.className,
        )}
      >
        <MemoComposerAutocompleteMenu {...surfaceProps.autocomplete} />
        {/* 用户拍板（2026-12-08，方案 B）：图片/文件附件固定排在引用胶囊上方，提示行紧贴引用栏下方与正文上方。（LP-0120 按 6072e9be6 恢复） */}
        <ComposerAttachmentsBar {...surfaceProps.attachments} />
        <ComposerChipsBar {...surfaceProps.chips} resolveProjectName={resolveProjectName} />
        <ComposerAttachmentNote
          note={resolveEffectiveComposerAttachmentNote({
            unsupportedFiles: viewState.viewModel.unsupportedFiles,
            adaptingStagedImages: viewState.viewModel.adaptingStagedImages,
            unsupportedStagedImages: viewState.viewModel.unsupportedStagedImages,
            viewModelAttachmentNote: viewState.viewModel.attachmentNoteText,
            stagedDowngradeNote: stagedImageDowngradeNote || handlers.stagedImageDowngradeNote,
          })}
        />
        <ComposerEditorSurface {...surfaceProps.editor} createPromptEditor={props.createPromptEditor} />
        <MemoComposerHiddenFileInput
          fileInputRef={fileInputRef}
          disabled={isDisabled || isAttachmentLocked || handlers.isReadingAttachments}
          onChange={stableFileInputChange}
        />
        <MemoComposerToolbarRow
          {...toolbarRowProps}
          onTriggerAttach={stableTriggerAttach}
          onUndoPromptOptimization={outerProps.onUndoPromptOptimization ? stableUndoPromptOptimization : undefined}
          localFilesDisabled={viewState.localFilesDisabled}
        />
      </form>

      {/* C-15：输入框卡片外侧下方底栏（绝对定位 top-full h-[20px]，占 .composer-area 底边距不撑高）；按 v0.1.3 基线还原（UIP-0186）透传当前模型以对齐 AGY 默认额度分组；按 6072e9be6 恢复（LP-0352）透传 connected 与 sessionKey */}
      <ComposerFooterBar
        metrics={outerProps.composerMetrics}
        tokenUsage={outerProps.tokenUsage}
        activeTurnDurationMs={outerProps.activeTurnDurationMs}
        quota={outerProps.quotaSummary}
        selectedModelId={outerProps.selectedModelId}
        onQuotaRefresh={outerProps.onQuotaRefresh}
        isSidePane={outerProps.isSidePane}
        connected={props.connected}
        sessionKey={outerProps.isSidePane ? (outerProps.paneId ?? "") : outerProps.creating ? "$new" : (viewState.selectedThreadId ?? "")}
      />

      <MemoPromptComposerOverlays
        props={outerProps}
        isDisabled={isDisabled}
        scheduledAtMs={scheduledAtMs}
        scheduleDialogOpen={scheduleDialogOpen}
        onScheduleDialogOpenChange={setScheduleDialogOpen}
        onConfirmScheduledAt={handleConfirmScheduledAt}
        scheduledDialogFinalFocus={handleScheduledDialogFinalFocus}
        inlineQuotePreview={inlineQuotePreview}
        closeInlineQuotePreview={closeInlineQuotePreview}
        pmHandleRef={runtime.pmHandleRef}
      />
    </div>
  );
}
