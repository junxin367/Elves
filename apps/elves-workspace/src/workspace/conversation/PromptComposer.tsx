import { cn, showToast } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readModelCatalogForInstance } from "../../protocol/composer/model-catalog";
import { reportComposerSendEventBlocked } from "../../protocol/composer/send-timing";
import { resolvePromptComposerModelsLoading } from "./composerViewModelHelpers";
import { ComposerAttachmentNote, ComposerAttachmentsBar } from "./ComposerAttachmentsBar";
import { ComposerAutocompleteMenu } from "./ComposerAutocompleteMenu";
import { shouldResetSlashSuppressionForOptimization } from "./ComposerBanners";
import { ComposerBlockedFallback, ComposerEditorSurface, ComposerTopBanners } from "./ComposerBodyParts";
import { ComposerChipsBar } from "./ComposerChipsBar";
import { ComposerFooterBar, ContextUsageRingButton } from "./ComposerFooterBar";
import { ComposerAddMenuButton, ComposerHoverTooltip, ComposerModelEffortMenu } from "./ComposerToolbarMenus";
import {
  ComposerHiddenFileInput,
  ComposerSendButtonIcon,
  ComposerToolbarFastToggle,
  ComposerToolbarLeadingControls,
  ComposerToolbarOptimizationControl,
  type ComposerToolbarRowProps,
  PromptComposerOverlays,
  buildComposerAddMenuBaseProps,
  buildComposerFormSurfaceProps,
  buildComposerModelMenuBaseProps,
  buildComposerToolbarRowProps,
} from "./PromptComposerControls";
import { usePromptComposerEditorRuntime, usePromptComposerSubmitAction, usePromptComposerViewState } from "./PromptComposerParts";
import { COMPOSER_SEND_BUTTON_SIZE_PX } from "./conversationModel";
import type { PromptComposerSendControls } from "./promptComposerGuards";
import {
  type ComposerApprovalFocusPromptLike,
  type PromptComposerExtendedProps,
  buildPromptComposerAddMenuGuardSnapshot,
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
import { registerProseMirrorPasteHandler, registerPromptFileMentionHostContext, syncComposerAutocompleteAria } from "./prosemirrorPromptBridge";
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

/**
 * 底部工具栏（C-10 + C-13 + C-14，严格分区）：
 * `[LEFT: addBtn(30px圆), permissionsBtn]` — `flex-1` — `[RIGHT: optimizeBtn, contextInfoBtn, fastBtn, modelBtn, sendWrap]`
 */
function ComposerToolbarRow(toolbar: ComposerToolbarRowProps) {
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
    mobileScrollCollapsed,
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
  // 用户要求（composer-view-model.js:769）：发送中采用 16px 星轨彗星（sessionActive），可引导态采用 steer 图标，停止态采用 stop，常规采用 arrowUp
  // 按 6072e9be6 恢复（LP-0481 / LP-0064）：主按钮 aria-label 与 title 统一由 deriveComposerSnapshot 推导，发送禁用/取回 starting/非当前编辑态由 resolvePromptComposerSendControls 收口。
  const primaryButtonAction = sendControls.primaryButtonAction;
  const baseActionLabel = viewModel.sendAriaLabel;
  const primaryButtonTitle = sendControls.sendTitleOverride || viewModel.sendTitle;

  return (
    <div
      className={cn(
        // 按 v0.1.3 基线还原手机分支（UIP-0195 连带，baseline-src style.css:1247 & composer.js:79）：<=760px 滚动折叠输入区时同步将工具栏 margin-top 归零（常态 6px / 审批紧凑态 4px）。
        "composer-toolbar flex flex-nowrap items-center justify-between gap-3 max-[760px]:-ml-[7px] max-[760px]:gap-1.5",
        compactForDock ? "mt-[4px]" : "mt-[6px]",
        mobileScrollCollapsed && "max-[760px]:mt-[var(--composer-toolbar-gap,0px)]",
      )}
    >
      <div className="composer-controls flex min-w-0 flex-1 flex-nowrap items-center gap-2 overflow-hidden max-[760px]:gap-0">
        {/* LEFT: addBtn(30px圆) + permissionsBtn */}
        {/* 按 6072e9be6 恢复（LP-0532 / LP-0126）：打开「+」菜单前刷新 Antigravity 命令/Skill 目录并互斥关闭当前 Slash/@ 补全浮层；拆分 localFilesSupported（隐藏）与 localFilesDisabled（旧服务禁用）。 */}
        <ComposerAddMenuButton {...addMenuBaseProps} localFilesDisabled={localFilesDisabled} onCloseAutocompleteMenus={onCloseAutocompleteMenus} />

        <ComposerToolbarLeadingControls
          props={props}
          isDisabled={isDisabled}
          sending={sending}
          selectedThreadId={selectedThreadId}
          threadMeta={threadMeta}
          permissionsSaving={permissionsSaving}
        />

        {/* 中间弹性留白，严格把右侧功能群组贴靠发送按钮 */}
        <div className="min-w-0 flex-1" aria-hidden="true" />

        {/* RIGHT: optimizeBtn, contextInfoBtn, fastBtn, modelBtn */}
        <ComposerToolbarOptimizationControl props={props} isDisabled={isDisabled} onUndoPromptOptimization={onUndoPromptOptimization} />
        <ContextUsageRingButton contextWindowInfo={contextWindowInfo} tokenUsage={tokenUsage} />
        <ComposerToolbarFastToggle props={props} isDisabled={isDisabled} />

        {/* W-17：合并模型 + 思考深度复合弹层，宽度采用 menuWidth="model"（250px～350px 自适应） */}
        {/* 按 6072e9be6 恢复（LP-0482 / LP-0527 / LP-0348 / LP-0555）：旧位置 assets/harness/features/composer/session-menu-controller.js:542-547 & conversation-pane.js:2574；模型按钮透传当前面板 backend={backend} 以区分 Claude 别名匹配与 Codex/AGY 解析，在目录加载中、失败或空列表时保持可见，禁用态按 resolveModelButtonDisabled 独立计算，硬离线自动收起菜单，选后恢复编辑器焦点 */}
        {capabilities.canSwitchModel ? <ComposerModelEffortMenu backend={backend} {...modelMenuBaseProps} /> : null}
      </div>

      {/* RIGHT END: sendWrap（上方悬浮 .composer-send-status + 28×28px 圆形发送/引导/停止按钮） */}
      <div
        className="composer-send relative flex shrink-0 flex-nowrap items-center"
        onPointerDownCapture={() => {
          // 用户要求增加日志：disabled 原生 button 不触发 click，在容器 pointerdown 捕获阶段记下禁用态点击原因（严禁记正文）。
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

        {/*
         * 用户明确要求（T-D8，同步核对原 tokens.css:118 与 conversation.css:447-458,605）：
         * 外观自定义“按钮颜色”仅作用普通主操作按钮；输入区发送/停止按钮始终保留原中性色
         * `bg-primary-bg text-primary-fg`（悬停 `--primary-hover` / 按下 `--primary-active`），
         * 不受 `--button-bg`/`--button-text` 影响，停止态亦采用同一中性色底色与图标。
         * 用户特定要求（C-14 / T-D2）：发送/停止按钮固定 28×28px 圆形（w-7 h-7 rounded-full），
         * 图标 18px strokeWidth=1.8（发送中态 16px 星轨彗星 Spinner，保持 opacity-100 cursor-wait）。
         */}
        <ComposerHoverTooltip content={primaryButtonTitle} className="shrink-0">
          <button
            type="button"
            data-role="composer-send-button"
            data-action={primaryButtonAction}
            data-queued-edit-state={sendControls.queuedEditState || undefined}
            aria-label={baseActionLabel}
            title={primaryButtonTitle}
            disabled={sendControls.sendDisabled}
            onPointerDown={onSendButtonPointerDown}
            onClick={() => {
              if (showStopButton) props.onStop?.();
              else onSubmitCurrent();
            }}
            style={{ width: `${COMPOSER_SEND_BUTTON_SIZE_PX}px`, height: `${COMPOSER_SEND_BUTTON_SIZE_PX}px` }}
            className={cn(
              // 按 v0.1.3 基线还原（UIP-0193 / UIP-0194，baseline-src style.css:513,997,1446,1886）：发送主按钮 font-size 22px / line-height 1（计算值 22px），移除 Tailwind transition 覆写以沿用全局 button 0.15s ease（background-color, border-color, opacity）过渡（桌面与手机共用）。
              "send-button inline-grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-full border-0 p-0 text-[22px] leading-none",
              // 用户要求（2026-12-21）：去除发送/停止圆形按钮 hover 变色，仅保留光标及按下态 --primary-active；仍严禁使用自定义按钮色。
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

/** 绑定 ProseMirror 宿主上下文、粘贴拦截、行内芯片点击、ARIA 同步、placeholder 就地更新与新建项目刷新事件 */
function usePromptComposerHostEffects(params: {
  readonly props: PromptComposerExtendedProps;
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
    (nextProjectId: string | null) => createWrappedProjectChangeHandler(props, closeInlineQuotePreview)(nextProjectId),
    [closeInlineQuotePreview, props],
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

export function PromptComposer(props: PromptComposerExtendedProps) {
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
      !props.isSidePane &&
      props.onSetScheduledAt &&
      (props.supportsScheduled !== undefined ? props.supportsScheduled === true : capabilities.canUseGoalAndSchedule),
  );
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
    hasTopQuotes,
    onSetGoalMode: next => {
      if (!next) props.onClearGoalMode?.();
      else if (!props.goalMode) props.onToggleGoalMode?.();
    },
    onSetScheduledAt: props.onSetScheduledAt,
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

  const { inlineQuotePreview, closeInlineQuotePreview, handleWrappedProjectChange, handleSendButtonPointerDown } = usePromptComposerHostEffects({
    props,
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
    onOpenScheduleDialog: () => {
      if (props.onSetScheduledAt) setScheduleDialogOpen(true);
    },
  });

  const topBannerProps = useMemo(
    () => (props.onProjectChange ? { ...props, onProjectChange: handleWrappedProjectChange } : props),
    [handleWrappedProjectChange, props],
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
    props,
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
    onOpenScheduleDialog: () => setScheduleDialogOpen(true),
    onSubmitCurrent: handleSubmitCurrentPrompt,
    onSendButtonPointerDown: handleSendButtonPointerDown,
    onRestoreEditorFocus: runtime.restoreEditorFocus,
    onCloseAutocompleteMenus: runtime.closeAutocompleteMenus,
    permissionsSaving: effectivePermissionsSaving,
    fastSaving: effectiveFastSaving,
  });
  const showBgTaskGlow = Boolean(viewState.effectiveHasBackgroundTasks && !props.creating);

  if (props.sideExpiredMode || props.externalWriter) {
    return <ComposerBlockedFallback props={props} />;
  }

  return (
    <div className="composer-anchor relative flex w-full min-w-0 flex-col">
      <ComposerTopBanners props={topBannerProps} isDisabled={isDisabled} />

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
        <ComposerAutocompleteMenu {...surfaceProps.autocomplete} />
        {/* 用户拍板（2026-12-08，方案 B）：图片/文件附件固定排在引用胶囊上方，提示行紧贴引用栏下方与正文上方。（LP-0120 按 6072e9be6 恢复） */}
        <ComposerAttachmentsBar {...surfaceProps.attachments} />
        <ComposerChipsBar {...surfaceProps.chips} />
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
        <ComposerHiddenFileInput
          fileInputRef={fileInputRef}
          disabled={isDisabled || isAttachmentLocked || handlers.isReadingAttachments}
          onChange={handlers.handleFileInputChange}
        />
        <ComposerToolbarRow {...toolbarRowProps} localFilesDisabled={viewState.localFilesDisabled} />
      </form>

      {/* C-15：输入框卡片外侧下方底栏（绝对定位 top-full h-[20px]，占 .composer-area 底边距不撑高）；按 v0.1.3 基线还原（UIP-0186）透传当前模型以对齐 AGY 默认额度分组；按 6072e9be6 恢复（LP-0352）透传 connected 与 sessionKey */}
      <ComposerFooterBar
        metrics={props.composerMetrics}
        tokenUsage={props.tokenUsage}
        activeTurnDurationMs={props.activeTurnDurationMs}
        quota={props.quotaSummary}
        selectedModelId={props.selectedModelId}
        onQuotaRefresh={props.onQuotaRefresh}
        isSidePane={props.isSidePane}
        connected={props.connected}
        sessionKey={props.isSidePane ? (props.paneId ?? "") : props.creating ? "$new" : (viewState.selectedThreadId ?? "")}
      />

      <PromptComposerOverlays
        props={props}
        isDisabled={isDisabled}
        scheduledAtMs={scheduledAtMs}
        scheduleDialogOpen={scheduleDialogOpen}
        onScheduleDialogOpenChange={setScheduleDialogOpen}
        inlineQuotePreview={inlineQuotePreview}
        closeInlineQuotePreview={closeInlineQuotePreview}
        pmHandleRef={runtime.pmHandleRef}
      />
    </div>
  );
}
