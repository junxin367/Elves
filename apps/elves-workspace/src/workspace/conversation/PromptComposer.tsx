import { Icon, Spinner, cn } from "@elves/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { ComposerAttachmentsBar } from "./ComposerAttachmentsBar";
import { ComposerAutocompleteMenu } from "./ComposerAutocompleteMenu";
import { FastModeToggle, PromptOptimizationControls, ScheduledSendDialog } from "./ComposerAuxBars";
import { ComposerBlockedFallback, ComposerEditorSurface, ComposerHiddenFileInput, ComposerTopBanners } from "./ComposerBodyParts";
import { ComposerChipsBar } from "./ComposerChipsBar";
import { ComposerFooterBar, ContextUsageRingButton } from "./ComposerFooterBar";
import { ComposerAddMenuButton, ComposerModelEffortMenu, ComposerPermissionSelect } from "./ComposerToolbarMenus";
import { COMPOSER_SEND_BUTTON_SIZE_PX, type SendDisposition } from "./conversationModel";
import type { PromptComposerProps } from "./promptComposerTypes";
import { syncComposerAutocompleteAria } from "./prosemirrorPromptBridge";
import { usePromptComposerHandlers } from "./usePromptComposerHandlers";
import {
  InlineQuotePreviewPopover,
  isTouchShortcutDevice,
  resolveComposerPlaceholder,
  serializePromptDocSignature,
  usePromptComposerSubmission,
  useProseMirrorInlineChipClicks,
  useProseMirrorLifecycle,
} from "./usePromptComposerLifecycle";

export { serializePromptDocSignature };
export type {
  PromptComposerFastModeState,
  PromptComposerProps,
  PromptEditorBridge,
  PromptEditorDocSnapshot,
  PromptEditorHandle,
  PromptEditorMountOptions,
  PromptSubmitPayload,
} from "./promptComposerTypes";

interface ComposerToolbarRowProps {
  readonly props: PromptComposerProps;
  readonly isDisabled: boolean;
  readonly sending: boolean;
  readonly showStopButton: boolean;
  readonly hasSubmittableContent: boolean;
  readonly sendDisposition: SendDisposition;
  readonly compactForDock: boolean;
  readonly mobileScrollCollapsed: boolean;
  readonly onTriggerAttach: () => void;
  readonly onOpenScheduleDialog: () => void;
  readonly onSubmitCurrent: () => void;
}

/**
 * 底部工具栏（C-10 + C-13 + C-14，严格分区）：
 * `[LEFT: addBtn(30px圆), permissionsBtn]` — `flex-1` — `[RIGHT: optimizeBtn, contextInfoBtn, fastBtn, modelBtn, sendWrap]`
 */
function ComposerToolbarRow({
  props,
  isDisabled,
  sending,
  showStopButton,
  hasSubmittableContent,
  sendDisposition,
  compactForDock,
  mobileScrollCollapsed,
  onTriggerAttach,
  onOpenScheduleDialog,
  onSubmitCurrent,
}: ComposerToolbarRowProps) {
  const {
    backend,
    capabilities,
    models = [],
    selectedModelId = "",
    reasoningEffort = "",
    allowUltraEffort = true,
    // 按 v0.1.3 基线还原（UIP-0107 / permissions.js:98）：新建 Codex 会话未显式传入权限时不默认回落 "configured"，由 /api/read/newSessionDefaults 与共享记忆决定（桌面“完全访问”85px、手机纯图标同源着色）。
    permissionMode = backend === "codex" ? (props.creating ? "" : "configured") : "default",
    tokenUsage = null,
    contextWindowInfo = null,
    text,
    creating = false,
    isSidePane = false,
    goalMode = false,
    scheduledAtMs = null,
    sendShortcut = "ctrl_enter",
    sendMode,
    sendStatusText = "",
  } = props;

  const permissionVisible =
    props.sessionPermissionsSupported !== undefined ? props.sessionPermissionsSupported && !isSidePane : capabilities.canSwitchPermissionMode;

  const isSteerAction = sendDisposition === "enqueue" && (props.canSteerOnSend === true || sendMode === "steer");
  // 用户要求（composer-view-model.js:769）：发送中采用 16px 星轨彗星（sessionActive），可引导态采用 steer 图标，停止态采用 stop，常规采用 arrowUp
  const primaryButtonAction = sending ? "sending" : showStopButton ? "stop" : isSteerAction ? "steer" : sendDisposition;
  const baseActionLabel = sending
    ? "正在发送"
    : showStopButton
      ? "停止当前执行"
      : sendDisposition === "enqueue"
        ? isSteerAction
          ? "立即引导发送"
          : "加入待发队列"
        : "发送消息";
  const shortcutSuffix = !showStopButton && !sending && !isTouchShortcutDevice() ? (sendShortcut === "enter" ? "（Enter）" : "（Ctrl+Enter）") : "";
  const primaryButtonTitle = `${baseActionLabel}${shortcutSuffix}`;

  return (
    <div
      className={cn(
        // 按 v0.1.3 基线还原手机分支（UIP-0195 连带，baseline-src style.css:1247 & composer.js:79）：<=760px 滚动折叠输入区时同步将工具栏 margin-top 归零（常态 6px / 审批紧凑态 4px）。
        "composer-toolbar flex flex-nowrap items-center justify-between gap-3 max-[760px]:-ml-[7px] max-[760px]:gap-1.5",
        compactForDock ? "mt-[4px]" : "mt-[6px]",
        mobileScrollCollapsed && "max-[760px]:mt-0",
      )}
    >
      <div className="composer-controls flex min-w-0 flex-1 flex-nowrap items-center gap-2 overflow-hidden max-[760px]:gap-0">
        {/* LEFT: addBtn(30px圆) + permissionsBtn */}
        <ComposerAddMenuButton
          backend={backend}
          capabilities={capabilities}
          creating={creating}
          isSidePane={isSidePane}
          disabled={isDisabled}
          scheduledAtMs={scheduledAtMs}
          goalMode={goalMode}
          goalDisabledReason={props.goalDisabledReason}
          canCompact={props.canCompact}
          compactionDisabled={props.compactionDisabled}
          contextWindowInfo={contextWindowInfo}
          onOpenScheduleDialog={props.onSetScheduledAt ? onOpenScheduleDialog : undefined}
          onTriggerCompaction={props.onTriggerCompaction}
          onToggleGoalMode={props.onToggleGoalMode ?? (goalMode ? props.onClearGoalMode : undefined)}
          onPickFilesAndFolders={props.onAddAttachments ? onTriggerAttach : undefined}
          onPickImages={props.onPickImages ?? (props.onAddAttachments ? onTriggerAttach : undefined)}
          onOpenIntent={props.onComposerFocusIntent}
        />

        {/* 用户要求权限紧邻“+”；小屏折叠为 28×36px 纯图标，侧边与未开启 sessionPermissions 的服务隐藏 */}
        <ComposerPermissionSelect
          backend={backend}
          isSidePane={isSidePane}
          visible={permissionVisible}
          permissionMode={permissionMode}
          supportedModes={props.supportedPermissionModes}
          pendingMode={props.permissionPendingMode}
          effectiveMode={props.permissionEffectiveMode}
          allowBypass={props.allowBypassPermission}
          disabled={isDisabled}
          onPermissionModeChange={props.onPermissionModeChange}
          onOpenIntent={props.onComposerFocusIntent}
        />

        {props.extraLeadingActions}

        {/* 中间弹性留白，严格把右侧功能群组贴靠发送按钮 */}
        <div className="min-w-0 flex-1" aria-hidden="true" />

        {/* RIGHT: optimizeBtn, contextInfoBtn, fastBtn, modelBtn */}
        {props.promptOptimization ? (
          <PromptOptimizationControls
            state={props.promptOptimization}
            disabled={isDisabled}
            hasPromptText={text.trim().length > 0}
            instances={props.promptOptimizationInstances ?? props.instances}
            models={props.promptOptimizationModels ?? models}
            defaultSystemPrompt={props.promptOptimizationDefaultSystemPrompt}
            onTrigger={props.onTriggerPromptOptimization}
            onCancel={props.onCancelPromptOptimization}
            onUndo={props.onUndoPromptOptimization}
            onUpdateSettings={props.onUpdatePromptOptimizationSettings}
            onSaveSettings={props.onSavePromptOptimizationSettings}
          />
        ) : null}

        <ContextUsageRingButton contextWindowInfo={contextWindowInfo} tokenUsage={tokenUsage} />

        {/* 按 v0.1.3 基线还原（UIP-0109）：透传 evaluateFastModePolicy 判定的 disabled/loading/reason 至桌面与手机共用 Fast 开关 */}
        {props.fastMode && props.fastMode.visible !== false && props.onToggleFastMode ? (
          <FastModeToggle
            enabled={props.fastMode.enabled}
            loading={props.fastMode.loading}
            disabled={isDisabled || props.fastMode.disabled}
            reason={props.fastMode.reason}
            onToggle={props.onToggleFastMode}
          />
        ) : null}

        {/* W-17：合并模型 + 思考深度复合弹层，宽度采用 menuWidth="model"（250px～350px 自适应） */}
        {capabilities.canSwitchModel && (models.length > 0 || selectedModelId) ? (
          <ComposerModelEffortMenu
            isMainPane={props.paneId === "main-pane"}
            models={models}
            selectedModelId={selectedModelId}
            reasoningEffort={reasoningEffort}
            allowUltraEffort={allowUltraEffort}
            canSwitchEffort={capabilities.canSwitchReasoningEffort}
            disabled={isDisabled}
            onModelChange={(nextModelId, nextEffort) => {
              props.onModelChange?.(nextModelId);
              if (nextEffort && nextEffort !== reasoningEffort) {
                props.onReasoningEffortChange?.(nextEffort);
              }
            }}
            onReasoningEffortChange={props.onReasoningEffortChange}
            onOpenIntent={props.onComposerFocusIntent}
          />
        ) : null}
      </div>

      {/* RIGHT END: sendWrap（上方悬浮 .composer-send-status + 28×28px 圆形发送/引导/停止按钮） */}
      <div className="composer-send relative flex shrink-0 flex-nowrap items-center">
        <span
          role="status"
          aria-live="polite"
          className="composer-send-status pointer-events-none absolute bottom-[calc(100%+6px)] left-1/2 z-[1] -translate-x-1/2 text-[0.78571rem] whitespace-nowrap text-muted empty:hidden"
        >
          {sendStatusText}
        </span>

        {/*
         * 用户明确要求（T-D8，同步核对原 tokens.css:118 与 conversation.css:447-458,605）：
         * 外观自定义“按钮颜色”仅作用普通主操作按钮；输入区发送/停止按钮始终保留原中性色
         * `bg-primary-bg text-primary-fg`（悬停 `--primary-hover` / 按下 `--primary-active`），
         * 不受 `--button-bg`/`--button-text` 影响，停止态亦采用同一中性色底色与图标。
         * 用户特定要求（C-14 / T-D2）：发送/停止按钮固定 28×28px 圆形（w-7 h-7 rounded-full），
         * 图标 18px strokeWidth=1.8（发送中态 16px 星轨彗星 Spinner，保持 opacity-100 cursor-wait）。
         */}
        <button
          type="button"
          data-role="composer-send-button"
          data-action={primaryButtonAction}
          aria-label={baseActionLabel}
          title={primaryButtonTitle}
          disabled={showStopButton ? false : isDisabled || sending || !hasSubmittableContent}
          onClick={() => {
            if (showStopButton) props.onStop?.();
            else onSubmitCurrent();
          }}
          style={{ width: `${COMPOSER_SEND_BUTTON_SIZE_PX}px`, height: `${COMPOSER_SEND_BUTTON_SIZE_PX}px` }}
          className={cn(
            // 按 v0.1.3 基线还原（UIP-0193 / UIP-0194，baseline-src style.css:513,997,1446,1886）：发送主按钮 font-size 22px / line-height 1（计算值 22px），移除 Tailwind transition 覆写以沿用全局 button 0.15s ease（background-color, border-color, opacity）过渡（桌面与手机共用）。
            "send-button inline-grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-full border-0 p-0 text-[22px] leading-none",
            "bg-primary-bg text-primary-fg hover:enabled:bg-primary-hover active:enabled:bg-primary-active",
            "focus-visible:outline focus-visible:outline-1 focus-visible:outline-focus-ring focus-visible:outline-offset-2",
            "[:root[data-input-modality=pointer]_&]:focus-visible:outline-none",
            "select-none [-webkit-user-select:none]",
            sending ? "cursor-wait opacity-100 disabled:cursor-wait disabled:opacity-100" : "disabled:cursor-not-allowed disabled:opacity-45",
          )}
        >
          {sending ? (
            <Spinner size={16} data-icon="sessionActive" className="text-primary-fg" />
          ) : showStopButton ? (
            <Icon name="stop" size={18} strokeWidth={1.8} />
          ) : isSteerAction ? (
            <Icon name="steer" size={18} strokeWidth={1.8} />
          ) : (
            <Icon name="arrowUp" size={18} strokeWidth={1.8} />
          )}
        </button>
      </div>
    </div>
  );
}

/**
 * 核心提示词输入区（C-01 ~ C-17 + S4 + S6，严格对齐 6072e9be6）：
 * - `.composer-anchor` 去掉多余 `gap-1.5`，使上方新建会话选择条 / `.composer-context`（`-mb-[1px]`）与 `form.composer` 顶部 1px 无缝叠合；
 * - `form.composer` 为 `rounded-[18px] border border-line bg-composer p-[6px] shadow-[0_2px_8px_#00000004]`，聚焦不变边框色；
 * - 接入 `has-background-tasks` 光晕、`composer-image-dragover` 内缩虚线框、`is-compact-for-approval` 紧凑态与 `is-mobile-scroll-collapsed`；
 * - 外置底栏（ComposerFooterBar）绝对定位在 `.composer-anchor` 底部外侧 `top-full h-[20px]`，复用 `.composer-area` 既有 20px 底边距。
 */
export function PromptComposer(props: PromptComposerProps) {
  const {
    paneId,
    backend,
    capabilities,
    text,
    onTextChange,
    fileMentions = [],
    skills = [],
    inlineQuotes = [],
    quotes = [],
    attachments = [],
    stagedImageDowngradeNote = "",
    goalMode = false,
    scheduledAtMs = null,
    confirmedRunning = false,
    sending = false,
    sendShortcut = "ctrl_enter",
    compactForDock = false,
    mobileScrollCollapsed = false,
    hasBackgroundTasks = false,
    createPromptEditor,
  } = props;

  const composerContainerRef = useRef<HTMLFormElement | null>(null);
  const pmHostRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [scheduleDialogOpen, setScheduleDialogOpen] = useState(false);

  const placeholder = useMemo(() => resolveComposerPlaceholder(props), [props]);

  // placeholder 变更时就地更新 dataset.placeholder，严禁触发编辑器重建
  useEffect(() => {
    const host = pmHostRef.current;
    if (!host) return;
    host.dataset.placeholder = placeholder;
  }, [placeholder]);

  const { isDisabled, currentDocSnapshot, currentDocSignature, sendDisposition, hasSubmittableContent, isComposerEmpty, lineCount, submitCurrentPrompt } =
    usePromptComposerSubmission(props);

  const handlers = usePromptComposerHandlers({
    paneId,
    backend,
    text,
    onTextChange,
    isDisabled,
    canManageAttachments: capabilities.canManageAttachments,
    unifiedStagedInputs: props.unifiedStagedInputs,
    attachments,
    onAddAttachments: props.onAddAttachments,
    slashItems: props.slashItems ?? [],
    workspaceFiles: props.workspaceFiles ?? [],
    onSearchWorkspaceFiles: props.onSearchWorkspaceFiles,
    onExecuteSlashCommand: props.onExecuteSlashCommand,
    onSelectSkillItem: props.onSelectSkillItem,
    onSelectFileMentionItem: props.onSelectFileMentionItem,
    sendShortcut,
    onSubmit: submitCurrentPrompt,
    onRecallLastQueuedMessage: props.onRecallLastQueuedMessage,
    editingQueued: props.editingQueued,
    onUndoQueuedEdit: props.onUndoQueuedEdit,
    isComposerEmpty,
    fileInputRef,
  });

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of props.projects ?? []) map.set(p.id, p.name);
    return map;
  }, [props.projects]);

  const { pmMounted, pmHandleRef } = useProseMirrorLifecycle({
    pmHostRef,
    externalHandleRef: props.editorHandleRef,
    createPromptEditor,
    backend,
    capabilities,
    placeholder,
    isDisabled,
    sendShortcut,
    currentDocSnapshot,
    currentDocSignature,
    resolveProjectName: id => projectNameById.get(id) ?? "",
    getCurrentProjectId: () => props.selectedProjectId ?? "",
    onTextChange,
    onEditorSnapshotSync: props.onEditorSnapshotSync,
    onSelectionChanged: handlers.handleSelectionChanged,
    onKeydown: handlers.handleProseMirrorKeyDown,
    onCompositionStart: handlers.handleCompositionStart,
    onCompositionEnd: handlers.handleCompositionEnd,
    onUndoAtEmptyHistory: handlers.handleUndoAtEmptyHistory,
    onComposerFocusIntent: props.onComposerFocusIntent,
    onComposerBlur: props.onComposerBlur,
    onSubmit: submitCurrentPrompt,
  });

  const { inlineQuotePreview, closeInlineQuotePreview } = useProseMirrorInlineChipClicks({
    pmHostRef,
    pmMounted,
    isDisabled,
    inlineQuotes,
    onOpenScheduleDialog: () => {
      if (props.onSetScheduledAt) setScheduleDialogOpen(true);
    },
    onOpenSkillFile: props.onOpenSkillFile,
    onOpenFileMention: props.onOpenFileMention,
  });

  // W-30：在编辑器真实输入节点（ProseMirror contenteditable 或回退 textarea）上维护 aria-controls / aria-expanded / aria-activedescendant
  useEffect(() => {
    const container = composerContainerRef.current;
    if (!container) return;
    const editorEl =
      pmHostRef.current?.querySelector<HTMLElement>('[contenteditable="true"]') ??
      pmHostRef.current ??
      container.querySelector<HTMLElement>('[data-role="prompt-textarea"]');
    syncComposerAutocompleteAria(editorEl, {
      expanded: Boolean(handlers.activeTriggerQuery),
      menuId: handlers.autocompleteMenuId,
      activeOptionId: handlers.activeAutocompleteOptionId,
    });
  }, [handlers.activeAutocompleteOptionId, handlers.activeTriggerQuery, handlers.autocompleteMenuId, pmMounted]);

  const showStopButton = confirmedRunning === true && !hasSubmittableContent && !sending;
  const showBgTaskGlow = Boolean(hasBackgroundTasks && !props.creating);

  if (props.sideExpiredMode || props.externalWriter) {
    return <ComposerBlockedFallback props={props} />;
  }

  return (
    <div className="composer-anchor relative flex w-full min-w-0 flex-col">
      <ComposerTopBanners props={props} isDisabled={isDisabled} />

      <form
        ref={composerContainerRef}
        data-role="prompt-composer"
        data-editor-engine={pmMounted ? "prosemirror" : "textarea-fallback"}
        data-compact-for-dock={compactForDock ? "true" : "false"}
        data-send-disposition={sendDisposition}
        data-background-tasks={showBgTaskGlow ? "active" : "idle"}
        onSubmit={event => {
          event.preventDefault();
          submitCurrentPrompt();
        }}
        onDragOver={event => {
          if (isDisabled || !capabilities.canManageAttachments) return;
          event.preventDefault();
          handlers.setDragOver(true);
        }}
        onDragLeave={() => handlers.setDragOver(false)}
        onDrop={handlers.handleDrop}
        onPaste={handlers.handlePaste}
        onMouseDown={event => {
          // 用户要求（2026-12-08）：点击编辑区卡片非控件空白留白处直接恢复编辑框焦点与可见光标，
          // 点击编辑框自身时若浏览器处于“activeElement 已在编辑框但 rangeCount === 0”的异常无光标态，下一帧兜底同步 ProseMirror 光标。
          if (isDisabled) return;
          const target = event.target as HTMLElement | null;
          if (!target) return;
          if (target.closest('button, a, input, select, [role="button"], [role="listbox"], [role="option"], [role="menu"]')) return;
          const editorEl =
            pmHostRef.current?.querySelector<HTMLElement>('[contenteditable="true"]') ??
            composerContainerRef.current?.querySelector<HTMLElement>('[data-role="prompt-textarea"]');
          if (!editorEl) return;
          if (editorEl.contains(target)) {
            if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
              window.requestAnimationFrame(() => {
                const sel = window.getSelection?.();
                if (document.activeElement === editorEl && sel && sel.rangeCount === 0) {
                  editorEl.focus();
                }
              });
            }
            return;
          }
          editorEl.focus();
          props.onComposerFocusIntent?.();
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
        <ComposerAutocompleteMenu
          menuId={handlers.autocompleteMenuId}
          activeQuery={handlers.activeTriggerQuery}
          slashItems={props.slashItems}
          workspaceFiles={props.workspaceFiles}
          activeIndex={handlers.autocompleteIndex}
          onActiveIndexChange={handlers.setAutocompleteIndex}
          onSelectSlashItem={handlers.handleSelectSlashItem}
          onSelectFileMention={handlers.handleSelectFileMention}
          loadingFiles={props.loadingWorkspaceFiles}
          loadingSkills={props.loadingSkills}
          hasProject={props.hasProject ?? (props.creating ? Boolean(props.selectedProjectId) : true)}
        />
        <ComposerAttachmentsBar
          attachments={attachments}
          stagedDowngradeNote={stagedImageDowngradeNote}
          disabled={isDisabled}
          onRemoveAttachment={props.onRemoveAttachment}
          onPreviewImage={props.onPreviewAttachmentImage}
          onPreviewVideo={props.onPreviewAttachmentVideo}
          onCopyImageNotice={props.onCopyImageNotice}
        />
        <ComposerChipsBar
          fileMentions={fileMentions}
          skills={skills}
          inlineQuotes={inlineQuotes}
          quotes={quotes}
          goalMode={goalMode}
          scheduledAtMs={scheduledAtMs}
          disabled={isDisabled}
          hasProseMirror={Boolean(createPromptEditor)}
          compactForDock={compactForDock}
          onRemoveFileMention={props.onRemoveFileMention}
          onRemoveSkill={props.onRemoveSkill}
          onRemoveInlineQuote={props.onRemoveInlineQuote}
          onRemoveQuote={props.onRemoveQuote}
          onClearAllQuotes={props.onClearAllQuotes}
          onJumpToQuoteSource={props.onJumpToQuoteSource}
          onExpandCompactQuotes={props.onComposerFocusIntent}
          onClearGoalMode={props.onClearGoalMode}
          onClearScheduledAt={props.onClearScheduledAt}
        />
        <ComposerEditorSurface
          isMainPane={paneId === "main-pane"}
          createPromptEditor={createPromptEditor}
          pmHostRef={pmHostRef}
          placeholder={placeholder}
          compactForDock={compactForDock}
          mobileScrollCollapsed={mobileScrollCollapsed}
          text={text}
          isDisabled={isDisabled}
          lineCount={lineCount}
          onTextChange={onTextChange}
          onFocusIntent={props.onComposerFocusIntent}
          onBlur={props.onComposerBlur}
          onCaretPosChange={handlers.setCaretPos}
          onTextareaKeyDown={handlers.handleTextareaKeyDown}
        />
        <ComposerHiddenFileInput fileInputRef={fileInputRef} existingCount={attachments.length} onAddAttachments={props.onAddAttachments} />
        <ComposerToolbarRow
          props={props}
          isDisabled={isDisabled}
          sending={sending}
          showStopButton={showStopButton}
          hasSubmittableContent={hasSubmittableContent}
          sendDisposition={sendDisposition}
          compactForDock={compactForDock}
          mobileScrollCollapsed={mobileScrollCollapsed}
          onTriggerAttach={() => void handlers.handleTriggerAttach()}
          onOpenScheduleDialog={() => setScheduleDialogOpen(true)}
          onSubmitCurrent={submitCurrentPrompt}
        />
      </form>

      {/* C-15：输入框卡片外侧下方底栏（绝对定位 top-full h-[20px]，占 .composer-area 底边距不撑高）；按 v0.1.3 基线还原（UIP-0186）透传当前模型以对齐 AGY 默认额度分组 */}
      <ComposerFooterBar
        metrics={props.composerMetrics}
        tokenUsage={props.tokenUsage}
        activeTurnDurationMs={props.activeTurnDurationMs}
        quota={props.quotaSummary}
        selectedModelId={props.selectedModelId}
        onQuotaRefresh={props.onQuotaRefresh}
        isSidePane={props.isSidePane}
      />

      {/* C-06：ProseMirror 内部 `.inline-quote` 点击预览浮层（联动 `.is-previewing`） */}
      {inlineQuotePreview ? (
        <InlineQuotePreviewPopover
          preview={inlineQuotePreview}
          isDisabled={isDisabled}
          onClose={closeInlineQuotePreview}
          onRemove={targetId => {
            const removed = pmHandleRef.current?.removeInlineQuoteById?.(targetId);
            if (!removed) props.onRemoveInlineQuote?.(targetId);
            closeInlineQuotePreview();
          }}
        />
      ) : null}

      {props.onSetScheduledAt ? (
        <ScheduledSendDialog open={scheduleDialogOpen} onOpenChange={setScheduleDialogOpen} initialAtMs={scheduledAtMs} onConfirm={props.onSetScheduledAt} />
      ) : null}
    </div>
  );
}
