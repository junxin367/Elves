import { cn } from "@elves/ui";
import type { KeyboardEvent, RefObject } from "react";
import { GoalStatusBar, ScheduledMessagesListBar } from "./ComposerAuxBars";
import { ExternalOwnershipBanner, NewChatCreationBar, PendingReceiptsBanner, SideExpiredBanner } from "./ComposerBanners";
import { buildAttachmentsFromBrowserFiles } from "./conversationModel";
import type { PromptComposerProps, PromptEditorBridge } from "./promptComposerTypes";

/** 输入区顶部外围堆叠条：待确认回执、定时消息列表、目标状态栏与新建会话栏。 */
export function ComposerTopBanners({ props, isDisabled }: { readonly props: PromptComposerProps; readonly isDisabled: boolean }) {
  return (
    <>
      <PendingReceiptsBanner
        receipts={props.pendingReceipts ?? []}
        onCheckReceipt={props.onCheckPendingReceipt}
        onManualConfirm={props.onManualConfirmPendingReceipt}
        onGiveUpWaiting={props.onGiveUpPendingReceipt}
      />
      <ScheduledMessagesListBar
        items={props.scheduledMessages ?? []}
        disabled={isDisabled}
        onEditScheduled={props.onEditScheduledMessage}
        onCancelScheduled={props.onCancelScheduledMessage}
      />
      <GoalStatusBar
        goal={props.activeGoal}
        disabled={isDisabled}
        onPause={props.onPauseGoal}
        onResume={props.onResumeGoal}
        onEdit={props.onEditGoal}
        onCancel={props.onCancelGoal}
      />
      {props.creating ? (
        <NewChatCreationBar
          projects={props.projects ?? []}
          selectedProjectId={props.selectedProjectId ?? null}
          onProjectChange={props.onProjectChange}
          gitBranch={props.gitBranch}
          instances={props.instances ?? []}
          selectedInstanceId={props.selectedInstanceId ?? ""}
          onInstanceChange={props.onInstanceChange}
          disabled={isDisabled}
        />
      ) : null}
    </>
  );
}

/** 提示词编辑器核心承载面（ProseMirror host 或纯文本回退 Textarea + 紧凑态多行草稿提示）。 */
export function ComposerEditorSurface({
  isMainPane = false,
  createPromptEditor,
  pmHostRef,
  placeholder,
  compactForDock,
  text,
  isDisabled,
  lineCount,
  onTextChange,
  onFocusIntent,
  onBlur,
  onCaretPosChange,
  onTextareaKeyDown,
}: {
  readonly isMainPane?: boolean;
  readonly createPromptEditor?: PromptEditorBridge["createPromptEditor"];
  readonly pmHostRef: RefObject<HTMLDivElement | null>;
  readonly placeholder: string;
  readonly compactForDock: boolean;
  readonly text: string;
  readonly isDisabled: boolean;
  readonly lineCount: number;
  readonly onTextChange: (nextText: string) => void;
  readonly onFocusIntent?: () => void;
  readonly onBlur?: () => void;
  readonly onCaretPosChange: (pos: number) => void;
  readonly onTextareaKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  return (
    <div className={cn("relative px-3 pt-2.5 pb-1.5", compactForDock && "py-1.5")}>
      {createPromptEditor ? (
        <div
          id={isMainPane ? "prompt" : undefined}
          ref={pmHostRef}
          data-role="prosemirror-host"
          data-placeholder={placeholder}
          aria-label="消息输入框"
          onPointerDown={() => onFocusIntent?.()}
          className={cn(
            "prompt-editor w-full overflow-y-auto text-[length:var(--font-size,14px)] leading-[1.5] text-fg outline-none select-text",
            compactForDock ? "min-h-[24px] max-h-[30px]" : "min-h-[52px] max-h-[220px]",
          )}
        />
      ) : (
        <textarea
          id={isMainPane ? "prompt" : undefined}
          data-role="prompt-textarea"
          aria-label="消息输入框"
          value={text}
          disabled={isDisabled}
          placeholder={placeholder}
          rows={compactForDock ? 1 : 2}
          onFocus={() => onFocusIntent?.()}
          onBlur={() => onBlur?.()}
          onSelect={event => onCaretPosChange(event.currentTarget.selectionStart ?? text.length)}
          onChange={event => {
            onTextChange(event.target.value);
            onCaretPosChange(event.currentTarget.selectionStart ?? event.target.value.length);
          }}
          onKeyDown={onTextareaKeyDown}
          className={cn(
            "w-full resize-none border-0 bg-transparent p-0 font-sans text-[length:var(--font-size,14px)] leading-[1.5] text-fg outline-none",
            "placeholder:text-muted select-text disabled:cursor-not-allowed disabled:opacity-55",
            compactForDock ? "min-h-[24px] max-h-[30px] overflow-y-hidden" : "min-h-[52px] max-h-[220px]",
          )}
        />
      )}
      {compactForDock && lineCount > 1 ? (
        <span
          data-role="compact-draft-hint"
          className="pointer-events-none absolute right-3 bottom-1.5 rounded-[4px] bg-side/90 px-1.5 py-0.5 text-[length:var(--menu-description-font-size,11px)] text-muted select-none"
        >
          {lineCount} 行草稿
        </span>
      ) : null}
    </div>
  );
}

/** 隐藏浏览器原生文件选择器，与桌面 __ELVES_LOCAL_INPUTS__ 桥接协同降级。 */
export function ComposerHiddenFileInput({
  fileInputRef,
  existingCount,
  onAddAttachments,
}: {
  readonly fileInputRef: RefObject<HTMLInputElement | null>;
  readonly existingCount: number;
  readonly onAddAttachments?: PromptComposerProps["onAddAttachments"];
}) {
  return (
    <input
      ref={fileInputRef}
      type="file"
      multiple
      hidden
      onChange={event => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = "";
        if (files.length === 0 || !onAddAttachments) return;
        const built = buildAttachmentsFromBrowserFiles(files, { existingCount });
        onAddAttachments(built.attachments, built.errors.join("；") || undefined);
      }}
    />
  );
}

/** 渲染侧边过期或外部占用替代横幅（命中时接管输入区）。 */
export function ComposerBlockedFallback({ props }: { readonly props: PromptComposerProps }) {
  if (props.sideExpiredMode) {
    return <SideExpiredBanner mode={props.sideExpiredMode} className={props.className} />;
  }
  if (props.externalWriter) {
    return (
      <ExternalOwnershipBanner
        description={props.externalWriterDescription}
        canRelease={props.canReleaseExternalWriter}
        retrying={props.externalWriterRetrying}
        releasing={props.externalWriterReleasing}
        disabled={Boolean(props.disabled)}
        onRetry={props.onRetryExternalWriter}
        onRelease={props.onReleaseExternalWriter}
        className={props.className}
      />
    );
  }
  return null;
}
