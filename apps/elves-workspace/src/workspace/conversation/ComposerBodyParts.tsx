import { cn } from "@elves/ui";
import { type KeyboardEvent, type RefObject, useLayoutEffect, useRef } from "react";
import { GoalStatusBar, ScheduledMessagesListBar } from "./ComposerAuxBars";
import { ExternalOwnershipBanner, NewChatCreationBar, PendingReceiptsBanner, SideExpiredBanner } from "./ComposerBanners";
import { buildAttachmentsFromBrowserFiles } from "./conversationModel";
import type { PromptComposerProps, PromptEditorBridge } from "./promptComposerTypes";

const PROMPT_EDITOR_MIN_HEIGHT_PX = 80;
const PROMPT_EDITOR_MAX_HEIGHT_PX = 180;

// 按 v0.1.3 基线还原（UIP-0191、UIP-0110）：ProseMirror 直接挂载在 div#prompt 上并运行时维护 ProseMirror / is-empty / goal-only 类名；
// React 侧 className 必须保持静态常量，紧凑态与禁用态改由 data-compact / aria-disabled 属性驱动，防止状态变化时覆写 className 抹除占位文案与排版规则（桌面与手机共用）。
const PROMPT_EDITOR_PM_HOST_CLASS =
  "prompt-editor w-full border-0 bg-transparent py-0 pr-0 pl-[4px] text-[length:var(--font-size,14px)] leading-[1.7] text-fg outline-none select-text whitespace-pre-wrap break-words transition-[height,min-height,max-height] duration-[240ms] ease-[cubic-bezier(.22,1,.36,1)] motion-reduce:transition-none data-[compact=true]:h-[max(24px,1.7em)] data-[compact=true]:min-h-[max(24px,1.7em)] data-[compact=true]:max-h-[max(24px,1.7em)] data-[compact=true]:overflow-hidden data-[compact=false]:h-[80px] data-[compact=false]:min-h-[80px] data-[compact=false]:max-h-[var(--prompt-editor-max-height,180px)] data-[compact=false]:overflow-y-hidden aria-disabled:cursor-not-allowed aria-disabled:opacity-45";

/** 输入区顶部外围堆叠条：待确认回执、（未由外部 dock 接管时的）定时消息与目标栏、以及与 .composer 1px 无缝叠合的新建会话栏。 */
export function ComposerTopBanners({ props, isDisabled }: { readonly props: PromptComposerProps; readonly isDisabled: boolean }) {
  const showInlineContext = !props.suppressTopContextBars && ((props.scheduledMessages?.length ?? 0) > 0 || Boolean(props.activeGoal));

  return (
    <>
      <PendingReceiptsBanner
        receipts={props.pendingReceipts ?? []}
        backend={props.backend}
        onCheckReceipt={props.onCheckPendingReceipt}
        onManualConfirm={props.onManualConfirmPendingReceipt}
        onGiveUpWaiting={props.onGiveUpPendingReceipt}
      />

      {showInlineContext ? (
        <div
          data-role="composer-context"
          className="composer-context mx-[12px] -mb-[1px] flex max-h-[min(32dvh,260px)] flex-col overflow-hidden rounded-t-[14px] rounded-b-none border border-b-0 border-line bg-control max-[760px]:mx-[8px]"
        >
          <ScheduledMessagesListBar
            items={props.scheduledMessages ?? []}
            disabled={isDisabled}
            embedded
            onEditScheduled={props.onEditScheduledMessage}
            onCancelScheduled={props.onCancelScheduledMessage}
          />
          <GoalStatusBar
            goal={props.activeGoal}
            disabled={isDisabled}
            embedded
            onPause={props.onPauseGoal}
            onResume={props.onResumeGoal}
            onEdit={props.onEditGoal}
            onCancel={props.onCancelGoal}
          />
        </div>
      ) : null}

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

/** 对齐 6072e9be6 prompt-editor.js::resizeEditorInput：80px 起步动态增高至 180px，超限才出现纵向滚动条并自动滚底跟随。 */
function syncPromptEditorHeight(el: HTMLElement | null, compactForDock: boolean): void {
  if (!el) return;
  if (compactForDock) {
    // 紧凑态严禁写死内联 height，交由 CSS `max(24px, 1.7em)` + 240ms 平滑过渡控制，同时归零滚顶避免伪滚动条与裁切第一行
    el.style.height = "";
    el.style.overflowY = "";
    el.scrollTop = 0;
    return;
  }
  el.style.height = `${PROMPT_EDITOR_MIN_HEIGHT_PX}px`;
  const maxHeight = PROMPT_EDITOR_MAX_HEIGHT_PX;
  const measured = Math.max(PROMPT_EDITOR_MIN_HEIGHT_PX, el.scrollHeight);
  const nextHeight = Math.min(measured, maxHeight);
  el.style.height = `${nextHeight}px`;
  const overflows = measured > maxHeight + 1;
  el.style.overflowY = overflows ? "auto" : "hidden";
  if (overflows) {
    el.scrollTop = el.scrollHeight;
  }
}

/**
 * 提示词编辑器核心承载面（C-03，对齐 conversation.css:19,44-49,114-116,205-212,1582-1591）：
 * - `.prompt-editor` 初始 `height: 80px; min-height: 80px; max-height: var(--prompt-editor-max-height, 180px); padding: 0 0 0 4px; line-height: 1.7`；
 * - 接入动态增高与滚底跟随；
 * - `compactForDock` 紧凑态收紧为 `max(24px, 1.7em)` + `240ms cubic-bezier(.22,1,.36,1)` 平滑过渡，多行草稿显示右下角 `.composer-draft-badge` 胶囊（不遮挡 placeholder）；
 * - 手机端滚动折叠（`mobileScrollCollapsed`）通过 `.composer-input` grid-template-rows 平滑收起编辑区。
 */
export function ComposerEditorSurface({
  isMainPane = false,
  createPromptEditor,
  pmHostRef,
  placeholder,
  compactForDock,
  mobileScrollCollapsed = false,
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
  readonly mobileScrollCollapsed?: boolean;
  readonly text: string;
  readonly isDisabled: boolean;
  readonly lineCount: number;
  readonly onTextChange: (nextText: string) => void;
  readonly onFocusIntent?: () => void;
  readonly onBlur?: () => void;
  readonly onCaretPosChange: (pos: number) => void;
  readonly onTextareaKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    const target = createPromptEditor ? pmHostRef.current : textareaRef.current;
    syncPromptEditorHeight(target, compactForDock);
  }, [compactForDock, createPromptEditor, pmHostRef, text]);

  const showDraftBadge = compactForDock && lineCount > 1 && text.trim().length > 0;

  return (
    <div
      className={cn(
        "composer-input min-w-0",
        "max-[760px]:grid max-[760px]:transition-[grid-template-rows,opacity] max-[760px]:duration-[180ms] max-[760px]:ease-out motion-reduce:transition-none",
        mobileScrollCollapsed ? "max-[760px]:grid-rows-[0fr] max-[760px]:opacity-0" : "max-[760px]:grid-rows-[1fr] max-[760px]:opacity-100",
      )}
    >
      <div className="composer-input-content relative min-w-0 max-[760px]:min-h-0 max-[760px]:overflow-hidden">
        {createPromptEditor ? (
          // 按 v0.1.3 基线还原（UIP-0192）：ProseMirror 宿主显式声明 role="textbox" 与 aria-multiline="true"（桌面与手机共用）。
          <div
            id={isMainPane ? "prompt" : undefined}
            ref={pmHostRef}
            data-role="prosemirror-host"
            data-compact={compactForDock ? "true" : "false"}
            data-placeholder={placeholder}
            role="textbox"
            aria-multiline="true"
            aria-label="消息输入"
            aria-placeholder={placeholder}
            aria-disabled={isDisabled ? "true" : "false"}
            onPointerDown={() => onFocusIntent?.()}
            className={PROMPT_EDITOR_PM_HOST_CLASS}
          />
        ) : (
          <textarea
            id={isMainPane ? "prompt" : undefined}
            ref={textareaRef}
            data-role="prompt-textarea"
            aria-label="消息输入"
            aria-disabled={isDisabled ? "true" : "false"}
            value={text}
            disabled={isDisabled}
            placeholder={placeholder}
            rows={compactForDock ? 1 : 3}
            onFocus={() => onFocusIntent?.()}
            onBlur={() => onBlur?.()}
            onSelect={event => onCaretPosChange(event.currentTarget.selectionStart ?? text.length)}
            onChange={event => {
              onTextChange(event.target.value);
              onCaretPosChange(event.currentTarget.selectionStart ?? event.target.value.length);
            }}
            onKeyDown={onTextareaKeyDown}
            className={cn(
              "prompt-editor block w-full resize-none border-0 bg-transparent py-0 pr-0 pl-[4px] font-sans text-[length:var(--font-size,14px)] leading-[1.7] text-fg outline-none",
              "placeholder:text-muted select-text disabled:cursor-not-allowed disabled:opacity-45",
              "transition-[height,min-height,max-height] duration-[240ms] ease-[cubic-bezier(.22,1,.36,1)] motion-reduce:transition-none",
              compactForDock
                ? "h-[max(24px,1.7em)] min-h-[max(24px,1.7em)] max-h-[max(24px,1.7em)] overflow-hidden"
                : "h-[80px] min-h-[80px] max-h-[var(--prompt-editor-max-height,180px)] overflow-y-hidden",
            )}
          />
        )}

        {showDraftBadge ? (
          <span
            aria-hidden="true"
            data-role="compact-draft-hint"
            className="composer-draft-badge visible pointer-events-none absolute right-[4px] bottom-[2px] z-[1] rounded-full border border-line bg-control px-[6px] py-[1px] text-[0.71429rem] leading-[1.4] text-muted select-none"
          >
            {lineCount} 行草稿
          </span>
        ) : null}
      </div>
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
    return (
      <div className="composer-anchor relative min-w-0">
        <SideExpiredBanner mode={props.sideExpiredMode} className={props.className} />
      </div>
    );
  }
  if (props.externalWriter) {
    const isMainPane = props.semanticIds !== false;
    const resolvedButtonVariant = props.externalWriterButtonVariant ?? (isMainPane ? "text" : "secondary");
    return (
      <div className="composer-anchor relative min-w-0">
        <ExternalOwnershipBanner
          description={props.externalWriterDescription ?? (isMainPane ? undefined : "另一个应用或终端当前正持有此会话的写入权限。")}
          canRelease={props.canReleaseExternalWriter}
          releaseConfirmDescription={props.externalWriterReleaseConfirmDescription}
          buttonVariant={resolvedButtonVariant}
          semanticIds={isMainPane}
          retrying={props.externalWriterRetrying}
          releasing={props.externalWriterReleasing}
          disabled={Boolean(props.disabled)}
          onRetry={props.onRetryExternalWriter}
          onRelease={props.onReleaseExternalWriter}
          className={props.className}
        />
      </div>
    );
  }
  return null;
}
