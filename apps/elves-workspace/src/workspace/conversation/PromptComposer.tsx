import { Icon, Spinner, cn } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ComposerAttachmentsBar } from "./ComposerAttachmentsBar";
import { ComposerAutocompleteMenu } from "./ComposerAutocompleteMenu";
import { FastModeToggle, PromptOptimizationControls, ScheduledSendDialog } from "./ComposerAuxBars";
import { ComposerBlockedFallback, ComposerEditorSurface, ComposerHiddenFileInput, ComposerTopBanners } from "./ComposerBodyParts";
import { ComposerChipsBar } from "./ComposerChipsBar";
import { ComposerFooterBar, ContextUsageRingButton } from "./ComposerFooterBar";
import { ComposerAddMenuButton, ComposerModelEffortMenu, ComposerPermissionSelect } from "./ComposerToolbarMenus";
import {
  COMPOSER_SEND_BUTTON_SIZE_PX,
  type ConversationBackend,
  type ConversationPaneCapabilities,
  type SendDisposition,
  decideSendDisposition,
} from "./conversationModel";
import type {
  PromptComposerProps,
  PromptEditorBridge,
  PromptEditorDocSnapshot,
  PromptEditorHandle,
  PromptEditorMountOptions,
  PromptSubmitPayload,
} from "./promptComposerTypes";
import { syncComposerAutocompleteAria } from "./prosemirrorPromptBridge";
import { usePromptComposerHandlers } from "./usePromptComposerHandlers";

export type {
  PromptComposerFastModeState,
  PromptComposerProps,
  PromptEditorBridge,
  PromptEditorDocSnapshot,
  PromptEditorHandle,
  PromptEditorMountOptions,
  PromptSubmitPayload,
} from "./promptComposerTypes";

export function serializePromptDocSignature(snapshot: PromptEditorDocSnapshot): string {
  const skillsSig = snapshot.skills
    .map(item => `${item.name}\u001F${item.path}\u001F${item.displayName ?? ""}\u001F${item.backend ?? ""}\u001F${item.unresolved ? "1" : "0"}`)
    .join("\u001E");
  const filesSig = snapshot.fileMentions
    .map(item => `${item.projectId ?? ""}\u001F${item.path}\u001F${item.isDir ? "1" : "0"}\u001F${item.unresolved ? "1" : "0"}`)
    .join("\u001E");
  const quotesSig = snapshot.inlineQuotes
    .map(
      item =>
        `${item.id}\u001F${item.kind}\u001F${item.text}\u001F${item.role ?? ""}\u001F${item.sourceMessageId ?? ""}\u001F${item.sourceThreadId ?? ""}\u001F${item.language ?? ""}`,
    )
    .join("\u001E");
  return `${snapshot.text}\u001D${snapshot.hasGoal ? "1" : "0"}\u001D${snapshot.scheduledAtMs ?? ""}\u001D${skillsSig}\u001D${filesSig}\u001D${quotesSig}`;
}

function useProseMirrorLifecycle({
  pmHostRef,
  createPromptEditor,
  backend,
  capabilities,
  placeholder,
  isDisabled,
  sendShortcut,
  currentDocSnapshot,
  currentDocSignature,
  onTextChange,
  onEditorSnapshotSync,
  onComposerFocusIntent,
  onComposerBlur,
  onSubmit,
}: {
  readonly pmHostRef: React.RefObject<HTMLDivElement | null>;
  readonly createPromptEditor?: PromptEditorBridge["createPromptEditor"];
  readonly backend: ConversationBackend;
  readonly capabilities: ConversationPaneCapabilities;
  readonly placeholder: string;
  readonly isDisabled: boolean;
  readonly sendShortcut: "enter" | "ctrl_enter";
  readonly currentDocSnapshot: PromptEditorDocSnapshot;
  readonly currentDocSignature: string;
  readonly onTextChange: (nextText: string) => void;
  readonly onEditorSnapshotSync?: (snapshot: PromptEditorDocSnapshot) => void;
  readonly onComposerFocusIntent?: () => void;
  readonly onComposerBlur?: () => void;
  readonly onSubmit: () => void;
}) {
  const pmHandleRef = useRef<PromptEditorHandle | null>(null);
  const latestDocSignatureFromPmRef = useRef<string | null>(null);
  const [pmMounted, setPmMounted] = useState(false);

  const callbacksRef = useRef({ onTextChange, onEditorSnapshotSync, onComposerFocusIntent, onComposerBlur, onSubmit });
  const latestMountMetaRef = useRef({ placeholder, isDisabled, sendShortcut, initialSnapshot: currentDocSnapshot });
  useEffect(() => {
    callbacksRef.current = { onTextChange, onEditorSnapshotSync, onComposerFocusIntent, onComposerBlur, onSubmit };
    latestMountMetaRef.current = { placeholder, isDisabled, sendShortcut, initialSnapshot: currentDocSnapshot };
  });

  // 原生 ProseMirror 挂载生命周期：严禁把 placeholder 加入依赖数组，防止切换提示文案重建编辑器
  useEffect(() => {
    const host = pmHostRef.current;
    if (!createPromptEditor || !host) {
      setPmMounted(false);
      return;
    }
    const mountMeta = latestMountMetaRef.current;
    host.dataset.placeholder = mountMeta.placeholder;
    const handle = createPromptEditor({
      element: host,
      placeholder: mountMeta.placeholder,
      readOnly: capabilities.readOnly,
      disabled: mountMeta.isDisabled,
      allowSkills: capabilities.canUseSkills,
      allowedSkillBackend: backend,
      sendShortcut: mountMeta.sendShortcut,
      getSendShortcut: () => latestMountMetaRef.current.sendShortcut,
      initialSnapshot: mountMeta.initialSnapshot,
      onDocChanged: snapshot => {
        latestDocSignatureFromPmRef.current = serializePromptDocSignature(snapshot);
        callbacksRef.current.onTextChange(snapshot.text);
        callbacksRef.current.onEditorSnapshotSync?.(snapshot);
      },
      onFocus: () => callbacksRef.current.onComposerFocusIntent?.(),
      onBlur: () => callbacksRef.current.onComposerBlur?.(),
      onSubmit: () => callbacksRef.current.onSubmit(),
    });
    pmHandleRef.current = handle;
    setPmMounted(true);
    return () => {
      handle.destroy();
      if (pmHandleRef.current === handle) pmHandleRef.current = null;
      setPmMounted(false);
    };
  }, [createPromptEditor, backend, capabilities.readOnly, capabilities.canUseSkills, pmHostRef]);

  useEffect(() => {
    const host = pmHostRef.current;
    if (!host) return;
    host.dataset.placeholder = placeholder;
  }, [placeholder, pmHostRef]);

  useEffect(() => {
    pmHandleRef.current?.setDisabled?.(isDisabled);
    pmHandleRef.current?.syncEditable?.();
  }, [isDisabled]);

  useEffect(() => {
    const handle = pmHandleRef.current;
    if (!handle?.setDoc) return;
    if (latestDocSignatureFromPmRef.current === currentDocSignature) {
      latestDocSignatureFromPmRef.current = null;
      return;
    }
    latestDocSignatureFromPmRef.current = null;
    handle.setDoc(currentDocSnapshot, { silent: true });
  }, [currentDocSignature, currentDocSnapshot]);

  return pmMounted;
}

interface ComposerToolbarRowProps {
  readonly props: PromptComposerProps;
  readonly isDisabled: boolean;
  readonly sending: boolean;
  readonly showStopButton: boolean;
  readonly hasSubmittableContent: boolean;
  readonly sendDisposition: SendDisposition;
  readonly onTriggerAttach: () => void;
  readonly onOpenScheduleDialog: () => void;
  readonly onSubmitCurrent: () => void;
}

function ComposerToolbarRow({
  props,
  isDisabled,
  sending,
  showStopButton,
  hasSubmittableContent,
  sendDisposition,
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
    permissionMode = "default",
    tokenUsage = null,
    contextWindowInfo = null,
    text,
    creating = false,
    isSidePane = false,
    goalMode = false,
    scheduledAtMs = null,
  } = props;

  // 用户要求（composer-view-model.js:769）：编辑区发送中状态同步采用方案 B 星轨彗星（sessionActive），
  // 替代旧 CSS 边框转圈；可引导态采用与队列行一致的 steer 图标，其余发送态采用 arrowUp（send）。
  const primaryButtonAction = sending ? "sending" : showStopButton ? "stop" : sendDisposition;
  const primaryButtonAriaLabel = sending
    ? "正在发送"
    : showStopButton
      ? "停止当前执行"
      : sendDisposition === "enqueue"
        ? props.canSteerOnSend
          ? "立即引导发送"
          : "加入待发队列"
        : "发送消息";

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 pb-2">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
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

        {/* 用户要求权限紧邻“+”；小屏只展示图标，侧边面板继承主会话权限不显示此入口 */}
        <ComposerPermissionSelect
          backend={backend}
          isSidePane={isSidePane}
          visible={capabilities.canSwitchPermissionMode}
          permissionMode={permissionMode}
          pendingMode={props.permissionPendingMode}
          effectiveMode={props.permissionEffectiveMode}
          allowBypass={props.allowBypassPermission}
          disabled={isDisabled}
          onPermissionModeChange={props.onPermissionModeChange}
          onOpenIntent={props.onComposerFocusIntent}
        />

        {props.extraLeadingActions}

        {/* W-17：合并模型 + 思考深度复合弹层，宽度采用 menuWidth="model"（250px～350px 自适应） */}
        {capabilities.canSwitchModel && models.length > 0 ? (
          <ComposerModelEffortMenu
            isMainPane={props.paneId === "main-pane"}
            models={models}
            selectedModelId={selectedModelId}
            reasoningEffort={reasoningEffort}
            allowUltraEffort={allowUltraEffort}
            canSwitchEffort={capabilities.canSwitchReasoningEffort}
            disabled={isDisabled}
            onModelChange={nextModelId => props.onModelChange?.(nextModelId)}
            onReasoningEffortChange={props.onReasoningEffortChange}
            onOpenIntent={props.onComposerFocusIntent}
          />
        ) : null}

        {props.fastMode && props.fastMode.visible !== false && props.onToggleFastMode ? (
          <FastModeToggle
            enabled={props.fastMode.enabled}
            loading={props.fastMode.loading}
            disabled={isDisabled || props.fastMode.disabled}
            reason={props.fastMode.reason}
            onToggle={props.onToggleFastMode}
          />
        ) : null}

        {props.promptOptimization ? (
          <PromptOptimizationControls
            state={props.promptOptimization}
            disabled={isDisabled}
            hasPromptText={text.trim().length > 0}
            onTrigger={props.onTriggerPromptOptimization}
            onCancel={props.onCancelPromptOptimization}
            onUndo={props.onUndoPromptOptimization}
            onUpdateSettings={props.onUpdatePromptOptimizationSettings}
          />
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <ContextUsageRingButton contextWindowInfo={contextWindowInfo} tokenUsage={tokenUsage} />
        {/*
         * 用户明确要求（T-D8，同步核对原 tokens.css:118 与 conversation.css:447-458,605）：
         * 外观自定义“按钮颜色”仅作用普通主操作按钮；输入区发送/停止按钮始终保留原中性色
         * `bg-primary-bg text-primary-fg`（悬停 `--primary-hover` / 按下 `--primary-active`），
         * 不受 `--button-bg`/`--button-text` 影响，停止态亦采用同一中性色底色与图标。
         * 用户特定要求（T-D2）：输入区发送/停止按钮固定 28px 圆形（w-7 h-7 rounded-full），
         * 发送中态（data-action="sending"）保持不透明（opacity-100 cursor-wait）并使用 16px 星轨彗星 Spinner。
         */}
        <button
          type="button"
          data-role="composer-send-button"
          data-action={primaryButtonAction}
          aria-label={primaryButtonAriaLabel}
          title={primaryButtonAriaLabel}
          disabled={showStopButton ? false : isDisabled || sending || !hasSubmittableContent}
          onClick={() => {
            if (showStopButton) props.onStop?.();
            else onSubmitCurrent();
          }}
          style={{ width: `${COMPOSER_SEND_BUTTON_SIZE_PX}px`, height: `${COMPOSER_SEND_BUTTON_SIZE_PX}px` }}
          className={cn(
            "send-button elves-focus-ring inline-grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-full border-0 p-0",
            "bg-primary-bg text-primary-fg hover:enabled:bg-primary-hover active:enabled:bg-primary-active",
            "select-none [-webkit-user-select:none] transition-[background-color,opacity] duration-150 motion-reduce:transition-none",
            sending ? "cursor-wait opacity-100 disabled:cursor-wait disabled:opacity-100" : "disabled:cursor-not-allowed disabled:opacity-40",
          )}
        >
          {sending ? (
            <Spinner size={16} data-icon="sessionActive" className="text-primary-fg" />
          ) : showStopButton ? (
            <Icon name="stop" size={12} />
          ) : (
            <Icon name="send" size={14} />
          )}
        </button>
      </div>
    </div>
  );
}

/**
 * 提交判定与可发送内容校验（对齐 composer-view-model.js:185,350,399,607,757）：
 * - 用户要求修复 AGY 已有回复/思考中仍持续显示“同步中…”：同步阶段一旦本轮回复/思考到达，必须在计算禁用态前立即释放；
 * - 用户要求压缩期间队列编辑与普通草稿一样可修改和发送，不能联动锁住输入框、附件或发送按钮；但实例停用时同步禁用附件增删；
 * - 用户要求压缩执行中空输入显示停止；有正文、附件或引用时仍可加入队列；只有定时标记而无正文/附件/引用时仍按空输入处理，执行中保留停止按钮；
 * - 用户拍板 OPT-011（第 4 项方案 B）：允许空正文仅引用直接发送；运行态与现行“仅图片/文件附件”保持一致，主按钮切换为「发送/排队」，清空引用与正文/附件后恢复「停止」；
 * - 用户要求主会话和侧边队列编辑时仍可选择后续模型；执行中选择不写进排队消息，后续新发送才应用；
 * - 用户要求从其他实例切换到 Claude/Antigravity 时仍能正常发送图片，先同步附件禁用态再自动把暂存原图转为内联图。
 */
function usePromptComposerSubmission(props: PromptComposerProps) {
  const {
    capabilities,
    text,
    fileMentions = [],
    skills = [],
    inlineQuotes = [],
    quotes = [],
    attachments = [],
    goalMode = false,
    scheduledAtMs = null,
    selectedModelId = "",
    reasoningEffort = "",
    permissionMode = "default",
    confirmedRunning = false,
    pendingLaunchToken = null,
    activeLaunchToken = null,
    hasStaleQueueOnly = false,
    sending = false,
    disabled = false,
  } = props;

  const isDisabled = disabled || capabilities.readOnly || !capabilities.canSend;
  const currentDocSnapshot = useMemo<PromptEditorDocSnapshot>(
    () => ({ text, skills, fileMentions, inlineQuotes, hasGoal: goalMode, scheduledAtMs }),
    [text, skills, fileMentions, inlineQuotes, goalMode, scheduledAtMs],
  );
  const currentDocSignature = useMemo(() => serializePromptDocSignature(currentDocSnapshot), [currentDocSnapshot]);
  const sendDisposition = decideSendDisposition({ confirmedRunning, pendingLaunchToken, activeLaunchToken, hasStaleQueueOnly });
  const hasSubmittableContent = Boolean(
    text.trim().length > 0 ||
      fileMentions.length > 0 ||
      skills.some(s => !s.unresolved && Boolean(s.path)) ||
      inlineQuotes.length > 0 ||
      quotes.length > 0 ||
      attachments.length > 0,
  );
  const lineCount = useMemo(() => (text ? text.split(/\r\n|\r|\n/u).length : 0), [text]);

  const submitCurrentPrompt = useCallback(() => {
    if (isDisabled || sending || !hasSubmittableContent) return;
    props.onSubmit?.({
      text,
      disposition: sendDisposition,
      modelId: selectedModelId,
      reasoningEffort,
      permissionMode,
      fileMentions,
      skills: skills.filter(s => !s.unresolved && Boolean(s.path)),
      inlineQuotes,
      quotes,
      attachments,
      goalMode,
      scheduledAtMs,
    });
  }, [
    attachments,
    fileMentions,
    goalMode,
    hasSubmittableContent,
    inlineQuotes,
    isDisabled,
    permissionMode,
    props,
    quotes,
    reasoningEffort,
    scheduledAtMs,
    selectedModelId,
    sendDisposition,
    sending,
    skills,
    text,
  ]);

  return { isDisabled, currentDocSnapshot, currentDocSignature, sendDisposition, hasSubmittableContent, lineCount, submitCurrentPrompt };
}

/**
 * 核心提示词输入区（PromptComposer，对齐 composer-view-model.js:65,155,616 与 W-30 组合框无障碍）：
 * - 用户要求当前会话存在后台任务时，编辑框显示强调色发光描边，并为编辑区内的所有提示文字添加“后台任务执行中，”前缀；
 * - 用户要求仅在当前对应会话存在实时后台任务时点亮编辑框发光描边；切换会话、新建会话、断线或任务归零后立即熄灭；
 * - 侧边面板使用侧边空闲占位并随发送快捷键动态生成（触屏不拼桌面快捷键）；删除锁定时在禁用态输入框直接说明原因与侧栏核对入口；
 * - 外置底栏（ComposerFooterBar）承载左下 `.composer-metrics` 会话 Token 统计与右下 `.claude-usage` 5h/7d 额度条。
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
    hasBackgroundTasks = false,
    placeholder = "输入消息，@ 引用文件，/ 插入技能…",
    createPromptEditor,
  } = props;

  const composerContainerRef = useRef<HTMLDivElement | null>(null);
  const pmHostRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [scheduleDialogOpen, setScheduleDialogOpen] = useState(false);

  const effectivePlaceholder = useMemo(() => {
    if (!hasBackgroundTasks || props.creating) return placeholder;
    return placeholder.startsWith("后台任务执行中，") ? placeholder : `后台任务执行中，${placeholder}`;
  }, [hasBackgroundTasks, placeholder, props.creating]);

  const { isDisabled, currentDocSnapshot, currentDocSignature, sendDisposition, hasSubmittableContent, lineCount, submitCurrentPrompt } =
    usePromptComposerSubmission(props);

  const pmMounted = useProseMirrorLifecycle({
    pmHostRef,
    createPromptEditor,
    backend,
    capabilities,
    placeholder: effectivePlaceholder,
    isDisabled,
    sendShortcut,
    currentDocSnapshot,
    currentDocSignature,
    onTextChange,
    onEditorSnapshotSync: props.onEditorSnapshotSync,
    onComposerFocusIntent: props.onComposerFocusIntent,
    onComposerBlur: props.onComposerBlur,
    onSubmit: submitCurrentPrompt,
  });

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
    fileInputRef,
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
    <div className="flex w-full min-w-0 flex-col gap-1.5">
      <ComposerTopBanners props={props} isDisabled={isDisabled} />

      <div
        ref={composerContainerRef}
        data-role="prompt-composer"
        data-editor-engine={pmMounted ? "prosemirror" : "textarea-fallback"}
        data-compact-for-dock={compactForDock ? "true" : "false"}
        data-send-disposition={sendDisposition}
        data-background-tasks={showBgTaskGlow ? "active" : "idle"}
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
          "composer relative flex w-full min-w-0 flex-col rounded-[14px] border border-line bg-composer text-fg",
          "transition-[border-color,box-shadow,background-color] duration-150 focus-within:border-focus-ring motion-reduce:transition-none",
          showBgTaskGlow && "border-accent-solid/75 shadow-[0_0_0_2px_color-mix(in_srgb,var(--accent)_22%,transparent)]",
          handlers.dragOver && "border-accent-solid bg-accent-solid/5",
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
        />
        <ComposerAttachmentsBar
          attachments={attachments}
          stagedDowngradeNote={stagedImageDowngradeNote}
          disabled={isDisabled}
          onRemoveAttachment={props.onRemoveAttachment}
          onPreviewImage={props.onPreviewAttachmentImage}
        />
        <ComposerChipsBar
          fileMentions={fileMentions}
          skills={skills}
          inlineQuotes={inlineQuotes}
          quotes={quotes}
          goalMode={goalMode}
          scheduledAtMs={scheduledAtMs}
          disabled={isDisabled}
          onRemoveFileMention={props.onRemoveFileMention}
          onRemoveSkill={props.onRemoveSkill}
          onRemoveInlineQuote={props.onRemoveInlineQuote}
          onRemoveQuote={props.onRemoveQuote}
          onJumpToQuoteSource={props.onJumpToQuoteSource}
          onClearGoalMode={props.onClearGoalMode}
          onClearScheduledAt={props.onClearScheduledAt}
        />
        <ComposerEditorSurface
          isMainPane={paneId === "main-pane"}
          createPromptEditor={createPromptEditor}
          pmHostRef={pmHostRef}
          placeholder={effectivePlaceholder}
          compactForDock={compactForDock}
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
          onTriggerAttach={() => void handlers.handleTriggerAttach()}
          onOpenScheduleDialog={() => setScheduleDialogOpen(true)}
          onSubmitCurrent={submitCurrentPrompt}
        />
      </div>

      {/* 输入框卡片外侧下方底栏：左 .composer-metrics Token 统计 + 右 .claude-usage 5h/7d 外置额度条 */}
      <ComposerFooterBar
        metrics={props.composerMetrics}
        tokenUsage={props.tokenUsage}
        activeTurnDurationMs={props.activeTurnDurationMs}
        quota={props.quotaSummary}
        onQuotaRefresh={props.onQuotaRefresh}
      />

      {props.onSetScheduledAt ? (
        <ScheduledSendDialog open={scheduleDialogOpen} onOpenChange={setScheduleDialogOpen} initialAtMs={scheduledAtMs} onConfirm={props.onSetScheduledAt} />
      ) : null}
    </div>
  );
}
