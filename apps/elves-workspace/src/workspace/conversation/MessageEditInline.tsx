import { Badge, Button, Icon, Spinner, cn } from "@elves/ui";
import { type ChangeEvent, type FormEvent, type KeyboardEvent, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isAppleTouchShortcutPlatform, isTouchOnlyShortcutEnvironment, resolveSendShortcutAction } from "../../protocol/composer/composer-rules";
import { antigravityUnsupportedGoalControl } from "../../protocol/goal/state";
import {
  type MessageEditOnboardingState,
  evaluateMessageEditState,
  resolveMessageEditKeyAction,
  resolveMessageEditTextareaLabel,
} from "../../protocol/messages/message-edit";
import { ComposerQuotesStrip } from "./ComposerChipsBar";
import type { ConversationBackend, InlineQuoteChip, TopQuoteCard, TranscriptItem } from "./conversationCoreModel";
import { extractEditableQuotesFromMessage } from "./transcriptFeaturesModel";

export interface MessageEditSavePayload {
  readonly item: TranscriptItem;
  readonly text: string;
  readonly quotes: readonly TopQuoteCard[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
}

export interface MessageEditInlineProps {
  readonly item: TranscriptItem;
  readonly backend?: ConversationBackend;
  readonly threadId?: string | null;
  readonly threadCwd?: string;
  readonly sendShortcut?: "enter" | "ctrl_enter";
  readonly submitting?: boolean;
  readonly pending?: boolean;
  readonly locked?: boolean;
  readonly unavailable?: boolean;
  /** 当服务端声明 thread.capabilities.messageEditHistory === true 时为 true（区分“编辑历史消息”/“编辑最后一条消息”） */
  readonly supportsHistoryEdit?: boolean;
  /** 当对接引擎编辑提交会回退工作区文件（如 Antigravity /rewind）时为 true，在按钮行左侧给出明确提示 */
  readonly revertsFiles?: boolean;
  /** 当服务端或会话声明 capabilities.messageEditModelSettings === true 时为 true */
  readonly supportsMessageEditModelSettings?: boolean;
  readonly selectedModel?: string | null;
  readonly selectedEffort?: string | null;
  readonly threadModel?: string | null;
  readonly threadReasoningEffort?: string | null;
  /** 外部注入的状态或错误文案（如提交失败说明）；存在时替代左侧回退提示 */
  readonly statusMessage?: string;
  readonly isErrorStatus?: boolean;
  /** 编辑提交分阶段进度（rewinding / reconnecting / sending） */
  readonly progressStage?: string | null;
  /** Antigravity 首次 CLI 引导失败状态（独立折行渲染引导区，不挤压取消/发送按钮行） */
  readonly onboarding?: MessageEditOnboardingState | null;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly supportsAgyOnboardingTerminal?: boolean;
  readonly onSave: (payload: MessageEditSavePayload) => void;
  readonly onCancel: () => void;
  readonly onClearError?: () => void;
  readonly onWarmInput?: (text: string) => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onLaunchOnboardingTerminal?: () => void | Promise<void>;
  readonly onCopyOnboardingCommand?: (command: string) => boolean | Promise<boolean>;
  readonly onSwitchVersion?: (item: TranscriptItem, versionIndex: number) => void;
  readonly className?: string;
}

// 按 6072e9be6 恢复（LP-0287）：旧位置 assets/harness/features/messages/message-edit.js:1202-1207
// Antigravity 历史编辑提交前预拦截非法 /goal 控制子命令，保留编辑态并在状态行给出提示，不发往后端。
export function resolveMessageEditSubmitValidationError(input: { readonly backend?: ConversationBackend; readonly text: string }): string {
  if (input.backend !== "antigravity") return "";
  const msg = antigravityUnsupportedGoalControl(input.text, { backend: "antigravity" });
  return typeof msg === "string" ? msg : "";
}

// 按 6072e9be6 恢复（LP-0629）：旧位置 assets/harness/features/composer/prompt-editor.js:824-876 & message-edit.js:1022-1026
// 历史消息编辑与主输入框共用滚动约束：实际输入才跟随末尾，状态刷新及撤销/重做保留阅读位置。
function resizeMessageEditorTextarea(input: HTMLTextAreaElement | null, { followEnd = false }: { readonly followEnd?: boolean } = {}): void {
  if (!input?.isConnected) return;
  const scrollTop = input.scrollTop;
  const rawValue = String(input.value ?? "");
  const followCaret = followEnd && document.activeElement === input && input.selectionStart === input.selectionEnd && input.selectionEnd === rawValue.length;
  input.style.height = "auto";
  const style = typeof getComputedStyle === "function" ? getComputedStyle(input) : null;
  const parsedMin = style ? Number.parseFloat(style.minHeight) : Number.NaN;
  const parsedMax = style ? Number.parseFloat(style.maxHeight) : Number.NaN;
  const minHeight = Number.isFinite(parsedMin) && parsedMin > 0 ? parsedMin : 54;
  const maxHeight = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 180;
  const contentHeight = Math.max(minHeight, input.scrollHeight);
  const targetHeight = Math.min(maxHeight, contentHeight);
  input.style.height = `${targetHeight}px`;
  input.style.overflowY = contentHeight > maxHeight ? "auto" : "hidden";
  if (contentHeight <= maxHeight) {
    input.scrollTop = 0;
  } else {
    input.scrollTop = followCaret ? input.scrollHeight : scrollTop;
  }
}

/**
 * 行内用户消息原地编辑组件（对齐 message-edit.js:380,744-1072 & conversation.css:1034,1638,1645）：
 * - 用户要求（message-edit.js:380,1258,1286）：Codex / Claude / Antigravity 编辑历史消息确认送达后不走清屏重载，
 *   保持编辑位置之前的全部历史轮次原位可见，同一帧内原位移除编辑框及后续旧分支并展示新正文，详情同步完成后立即解锁、侧栏后台异步刷新；
 * - 用户要求（2026-12-08）：历史消息行内编辑同样拦截 `/goal` + 引用组合，禁用发送并在状态行给出明确提示；（LP-0627 按 6072e9be6 恢复）
 * - 用户要求（2026-12-09）：纯图片或纯音频/视频/PDF 附件消息（无文字正文）在历史行内编辑时同样允许直接重发；（LP-0627 按 6072e9be6 恢复）
 * - 用户要求编辑会话消息发送中转圈同步使用方案 B 星轨彗星（sessionActive），与主编辑区发送按钮保持一致。（LP-0627、LP-0629 按 6072e9be6 恢复）
 * - 用户要求（2026-12-02）：当所对接引擎编辑提交会回退工作区文件时，在按钮行左侧给出明确提示；
 *   Codex/Claude 等不回退文件的引擎默认隐藏该节点，保持原有简洁布局。（LP-0627、LP-0629 按 6072e9be6 恢复）
 * - 用户要求（conversation.css:1638,1645）：行内编辑框引用胶囊栏单行横向滚动、桌面 max-w 220px / 手机 max-w 140px，胶囊与清空按钮 flex-none 不压缩。
 */
async function copyOnboardingCommandText(
  command: string,
  onCopyOnboardingCommand?: (cmd: string) => boolean | void | Promise<boolean | void>,
): Promise<boolean> {
  if (!command) return true;
  if (onCopyOnboardingCommand) {
    return Boolean(await onCopyOnboardingCommand(command));
  }
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
    return navigator.clipboard.writeText(command).then(
      () => true,
      () => false,
    );
  }
  return false;
}

function useMessageEditEffects({
  itemId,
  text,
  onboarding,
  extractedRef,
  lastEditItemIdRef,
  textareaRef,
  nextFollowEndRef,
  setText,
  setQuotes,
  setInlineQuotes,
  setLocalValidationError,
  setLocalRevealCommand,
}: {
  readonly itemId: string;
  readonly text: string;
  readonly onboarding: MessageEditInlineProps["onboarding"];
  readonly extractedRef: { readonly current: ReturnType<typeof extractEditableQuotesFromMessage> };
  readonly lastEditItemIdRef: { current: string };
  readonly textareaRef: { readonly current: HTMLTextAreaElement | null };
  readonly nextFollowEndRef: { current: boolean };
  readonly setText: (next: string) => void;
  readonly setQuotes: (next: readonly TopQuoteCard[]) => void;
  readonly setInlineQuotes: (next: readonly InlineQuoteChip[]) => void;
  readonly setLocalValidationError: (next: string) => void;
  readonly setLocalRevealCommand: (next: boolean) => void;
}) {
  // 按 6072e9be6 恢复（LP-0001）：仅在切换编辑目标 item.id 时重置草稿，避免父组件重渲染挂载引导区或回执更新时清空用户输入。
  useEffect(() => {
    if (lastEditItemIdRef.current === itemId) return;
    lastEditItemIdRef.current = itemId;
    const latest = extractedRef.current;
    setText(latest.promptText);
    setQuotes(latest.topQuotes);
    setInlineQuotes(latest.inlineQuotes);
    setLocalValidationError("");
  }, [extractedRef, itemId, lastEditItemIdRef, setInlineQuotes, setLocalValidationError, setQuotes, setText]);

  useEffect(() => {
    setLocalRevealCommand(false);
  }, [onboarding, setLocalRevealCommand]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, [itemId, textareaRef]);

  useLayoutEffect(() => {
    resizeMessageEditorTextarea(textareaRef.current, { followEnd: nextFollowEndRef.current });
    nextFollowEndRef.current = false;
  }, [itemId, nextFollowEndRef, text, textareaRef]);
}

export function MessageEditInline({
  item,
  backend,
  threadId = null,
  threadCwd = "",
  sendShortcut = "ctrl_enter",
  submitting = false,
  pending = false,
  locked = false,
  unavailable = false,
  supportsHistoryEdit = false,
  revertsFiles = false,
  supportsMessageEditModelSettings,
  selectedModel,
  selectedEffort,
  threadModel,
  threadReasoningEffort,
  statusMessage = "",
  isErrorStatus = false,
  progressStage = "",
  onboarding = null,
  isDesktopClient = false,
  isAndroidContainer = false,
  supportsAgyOnboardingTerminal = false,
  onSave,
  onCancel,
  onClearError,
  onWarmInput,
  onJumpToQuoteSource,
  onLaunchOnboardingTerminal,
  onCopyOnboardingCommand,
  onSwitchVersion,
  className,
}: MessageEditInlineProps) {
  const extracted = useMemo(() => extractEditableQuotesFromMessage(item), [item]);
  const extractedRef = useRef(extracted);
  extractedRef.current = extracted;
  const lastEditItemIdRef = useRef(item.id);
  const [text, setText] = useState(extracted.promptText);
  const [quotes, setQuotes] = useState<readonly TopQuoteCard[]>(extracted.topQuotes);
  const [inlineQuotes, setInlineQuotes] = useState<readonly InlineQuoteChip[]>(extracted.inlineQuotes);
  const [localValidationError, setLocalValidationError] = useState("");
  const [localRevealCommand, setLocalRevealCommand] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const nextFollowEndRef = useRef(false);

  const idSeed = useId();
  const onboardingId = `message-editor-onboarding-${idSeed}`;
  const statusId = `message-editor-status-${idSeed}`;
  const hintId = `message-editor-hint-${idSeed}`;

  useMessageEditEffects({
    itemId: item.id,
    text,
    onboarding,
    extractedRef,
    lastEditItemIdRef,
    textareaRef,
    nextFollowEndRef,
    setText,
    setQuotes,
    setInlineQuotes,
    setLocalValidationError,
    setLocalRevealCommand,
  });

  const originalQuotedRefs = useMemo(
    () =>
      (item.quotes ?? []).map(q => ({
        ...q,
        path: q.sourcePath,
      })),
    [item.quotes],
  );

  const evaluated = useMemo(
    () =>
      evaluateMessageEditState({
        text,
        originalText: extracted.promptText,
        quotes,
        inlineQuotes,
        backend,
        threadId,
        threadCwd,
        quotedReferences: originalQuotedRefs,
        attachments: item.attachments,
        media: item.media,
        selectedModel,
        selectedEffort,
        threadModel,
        threadReasoningEffort,
        supportsMessageEditModelSettings,
        submitting,
        pending,
        locked,
        unavailable,
        error: localValidationError || statusMessage,
        progressStage,
        revertsFiles,
        onboarding,
        isDesktopClient,
        supportsAgyOnboardingTerminal,
        localRevealCommand,
      }),
    [
      text,
      extracted.promptText,
      quotes,
      inlineQuotes,
      backend,
      threadId,
      threadCwd,
      originalQuotedRefs,
      item.attachments,
      item.media,
      selectedModel,
      selectedEffort,
      threadModel,
      threadReasoningEffort,
      supportsMessageEditModelSettings,
      submitting,
      pending,
      locked,
      unavailable,
      localValidationError,
      statusMessage,
      progressStage,
      revertsFiles,
      onboarding,
      isDesktopClient,
      supportsAgyOnboardingTerminal,
      localRevealCommand,
    ],
  );

  const versions = item.editVersions ?? [];
  const activeVersionIndex = item.activeVersionIndex ?? Math.max(0, versions.length - 1);
  const canMutateQuotes = !evaluated.locked && !evaluated.unavailable;
  const effectiveError =
    evaluated.isErrorStatus || (Boolean(localValidationError || statusMessage) && (Boolean(localValidationError) || isErrorStatus) && !evaluated.inProgress);
  const describedBy = [evaluated.onboardingView ? onboardingId : "", evaluated.statusText ? statusId : "", evaluated.showRevertHint ? hintId : ""]
    .filter(Boolean)
    .join(" ");

  const handleSubmit = useCallback(() => {
    if (evaluated.sendDisabled) return;
    const validationError = resolveMessageEditSubmitValidationError({ backend, text });
    if (validationError) {
      setLocalValidationError(validationError);
      return;
    }
    setLocalValidationError("");
    onSave({
      item,
      text,
      quotes,
      inlineQuotes: evaluated.activeInlineQuotes,
    });
  }, [backend, evaluated.activeInlineQuotes, evaluated.sendDisabled, item, onSave, quotes, text]);

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    handleSubmit();
  };

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const inputType = String((event.nativeEvent as InputEvent | undefined)?.inputType ?? "");
    nextFollowEndRef.current = !["historyUndo", "historyRedo"].includes(inputType);
    const nextText = event.target.value;
    setText(nextText);
    setLocalValidationError("");
    onClearError?.();
    onWarmInput?.(nextText);
  };

  const handleRemoveQuote = useCallback(
    (quoteId: string) => {
      if (!canMutateQuotes) return;
      setQuotes(prev => prev.filter(entry => entry.id !== quoteId));
      setLocalValidationError("");
      onClearError?.();
    },
    [canMutateQuotes, onClearError],
  );

  const handleClearAllQuotes = useCallback(() => {
    if (!canMutateQuotes) return;
    setQuotes([]);
    setLocalValidationError("");
    onClearError?.();
  }, [canMutateQuotes, onClearError]);

  const handleCopyOnboardingCommand = async () => {
    const command = String(onboarding?.command ?? "").trim();
    if (!command) return;
    if (!(await copyOnboardingCommandText(command, onCopyOnboardingCommand))) {
      setLocalRevealCommand(true);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    runMessageEditTextareaKeyDown({
      event,
      el: textareaRef.current,
      sendShortcut,
      locked: evaluated.locked,
      inputReadOnly: evaluated.inputReadOnly,
      isAndroidContainer,
      onCancel,
      onSubmit: handleSubmit,
      onManualNewline: nextValue => {
        nextFollowEndRef.current = true;
        setText(nextValue);
        setLocalValidationError("");
        onClearError?.();
        onWarmInput?.(nextValue);
      },
    });
  };

  return (
    <form
      data-role="message-edit-inline"
      data-message-id={item.id}
      data-reverts-files={revertsFiles ? "true" : "false"}
      aria-busy={evaluated.formAriaBusy ? "true" : "false"}
      onSubmit={handleFormSubmit}
      // 用户要求已发送消息编辑交互 UI（除按钮外）与 6072e9be6 基线 conversation.css:1019,1053 对齐：全宽无边框圆角 18px 灰底、聚焦内描边 1px --line。
      className={cn(
        "message-editor m-0 box-border flex w-full min-w-0 flex-col rounded-[18px] border-0 bg-hover px-[14px] py-[12px] text-fg focus-within:outline focus-within:outline-1 focus-within:outline-line",
        className,
      )}
    >
      {/* 按 6072e9be6 恢复（LP-0012）：复用 ComposerQuotesStrip 呈现分裂式顶部引用胶囊与轻量预览 Popover，
          仅当存在顶部引用时挂载；移除全部顶部引用或卸载编辑器时精准销毁所属 Popover，不误关主输入框预览。
          保留 ComposerQuotesStrip 自带 mb-2（8px）对齐基线 .composer-context-bar margin-bottom。 */}
      {quotes.length > 0 ? (
        <ComposerQuotesStrip
          quotes={quotes}
          disabled={!canMutateQuotes}
          compactForDock={false}
          dataRole="edit-unwrapped-quotes"
          className="message-editor-quotes"
          onJumpToQuoteSource={onJumpToQuoteSource}
          onRemoveQuote={handleRemoveQuote}
          onClearAllQuotes={handleClearAllQuotes}
        />
      ) : null}

      <textarea
        ref={textareaRef}
        aria-label={resolveMessageEditTextareaLabel(supportsHistoryEdit)}
        aria-describedby={describedBy || undefined}
        value={text}
        readOnly={evaluated.inputReadOnly}
        rows={2}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        // 对齐 6072e9be6 conversation.css:1020-1021：透明无边框无内边距、54px～--prompt-editor-max-height、继承字体且行高 1.625。
        className="message-editor-input m-0 box-border block max-h-[var(--prompt-editor-max-height,180px)] min-h-[54px] w-full resize-none overflow-y-hidden border-0 bg-transparent p-0 [font:inherit] leading-[1.625] text-fg outline-none focus:outline-none read-only:opacity-65"
      />

      {/* 按 6072e9be6 恢复（LP-0627）：旧位置 assets/harness/features/messages/message-edit.js:846-939；
          AGY 首次 CLI 引导独立折行展示于输入框与操作栏之间，不挤压取消/发送按钮行。 */}
      {evaluated.onboardingView ? (
        <MessageEditOnboardingPanel
          onboardingId={onboardingId}
          view={evaluated.onboardingView}
          onLaunchOnboardingTerminal={onLaunchOnboardingTerminal}
          onCopyOnboardingCommand={handleCopyOnboardingCommand}
        />
      ) : null}

      <MessageEditActionsRow
        item={item}
        statusId={statusId}
        hintId={hintId}
        describedBy={describedBy}
        effectiveError={effectiveError}
        evaluated={evaluated}
        submitting={submitting}
        versions={versions}
        activeVersionIndex={activeVersionIndex}
        onSelectVersion={nextIdx => {
          const target = versions[nextIdx];
          if (target) setText(target.text);
          setLocalValidationError("");
          onSwitchVersion?.(item, nextIdx);
        }}
        onCancel={onCancel}
      />
    </form>
  );
}

function MessageEditOnboardingPanel(props: {
  readonly onboardingId: string;
  readonly view: NonNullable<ReturnType<typeof evaluateMessageEditState>["onboardingView"]>;
  readonly onLaunchOnboardingTerminal?: () => void | Promise<void>;
  readonly onCopyOnboardingCommand: () => void | Promise<void>;
}) {
  const { onboardingId, view, onLaunchOnboardingTerminal, onCopyOnboardingCommand } = props;
  return (
    <div
      id={onboardingId}
      role="alert"
      data-role="message-editor-onboarding"
      // 对齐 6072e9be6 conversation.css:1043-1051（按钮样式按用户要求保留现有 Button）
      className="message-editor-onboarding mt-2 flex flex-col gap-2 rounded-[var(--radius-control,8px)] border border-[color-mix(in_srgb,var(--warning-text,var(--warning))_30%,var(--line))] bg-[color-mix(in_srgb,var(--warning-text,var(--warning))_8%,var(--bg))] px-3 py-2.5 text-fg"
    >
      <div className="message-editor-onboarding-head flex items-start gap-1.5 text-[length:var(--control-font-size-sm,0.85714rem)] leading-[1.45] text-[color:var(--warning-text,var(--warning))]">
        <span className="message-editor-onboarding-icon inline-flex h-[1.45em] shrink-0 items-center justify-center" aria-hidden="true">
          <Icon name="alertTriangle" size="1em" className="shrink-0" />
        </span>
        <span className="message-editor-onboarding-text min-w-0 flex-1 [overflow-wrap:anywhere]">{view.text}</span>
      </div>

      {view.showCommand ? (
        <code
          data-role="message-editor-onboarding-cmd"
          className="message-editor-onboarding-cmd m-0 block min-w-0 rounded-[var(--radius-control,8px)] border border-line bg-bg px-2 py-1.5 font-[family-name:var(--code-font-family,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace)] text-[length:var(--control-font-size-sm,0.85714rem)] leading-[1.45] text-fg [overflow-wrap:anywhere] select-text [-webkit-user-select:text]"
        >
          {view.command}
        </code>
      ) : null}

      {view.showActions ? (
        <div className="message-editor-onboarding-actions flex flex-wrap items-center gap-2">
          {view.showOpenButton ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              compact
              disabled={view.openDisabled}
              aria-label={view.openBusy ? view.openBusyLabel : "在本机终端打开 Antigravity CLI 完成首次引导"}
              aria-busy={view.openBusy ? "true" : undefined}
              onClick={() => void onLaunchOnboardingTerminal?.()}
              className="message-editor-onboarding-open relative"
            >
              <span className={cn("inline-flex items-center gap-[5px]", view.openBusy && "invisible")}>
                <Icon name="terminal" size={13} />
                <span>打开终端完成引导</span>
              </span>
              {view.openBusy ? (
                <span className="pointer-events-none absolute inset-0 inline-flex items-center justify-center">
                  <Spinner size={14} data-icon="sessionActive" />
                </span>
              ) : null}
            </Button>
          ) : null}

          {view.showCopyButton ? (
            <Button
              type="button"
              variant={view.copyVariant}
              size="sm"
              compact
              aria-label="复制 Antigravity 首次引导命令"
              leadingIcon={<Icon name="copy" size={13} />}
              onClick={() => void onCopyOnboardingCommand()}
              className="message-editor-onboarding-copy"
            >
              复制命令
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function MessageEditActionsRow(props: {
  readonly item: MessageEditInlineProps["item"];
  readonly statusId: string;
  readonly hintId: string;
  readonly describedBy: string;
  readonly effectiveError: boolean;
  readonly evaluated: ReturnType<typeof evaluateMessageEditState>;
  readonly submitting: boolean;
  readonly versions: ReadonlyArray<{ readonly text: string }>;
  readonly activeVersionIndex: number;
  readonly onSelectVersion: (nextIdx: number) => void;
  readonly onCancel: () => void;
}) {
  const { statusId, hintId, describedBy, effectiveError, evaluated, submitting, versions, activeVersionIndex, onSelectVersion, onCancel } = props;
  // 按 6072e9be6 恢复（LP-0287）：旧位置 assets/harness/features/messages/message-edit.js:838-844；
  // submitting 与 pending 确认送达阶段均保持发送按钮 aria-busy="true" 与锁宽 sessionActive 星轨彗星加载态。
  const buttonLoading = submitting || evaluated.inProgress;
  return (
    /* 操作行对齐 6072e9be6 conversation.css:1022,1033-1040：单行不折行、顶部 10px、间距 6px；左侧文案可自然换行不截断（按钮保留原样） */
    <div className="message-editor-actions mt-[10px] flex flex-nowrap items-center justify-end gap-[6px]">
      {evaluated.statusText ? (
        <small
          id={statusId}
          role="status"
          data-role="message-editor-status"
          className={cn(
            "message-editor-status m-0 block min-w-0 flex-1 text-[length:var(--control-font-size-sm,0.85714rem)] leading-[1.45] [overflow-wrap:anywhere] select-text",
            effectiveError ? "error-text text-danger-text" : "text-muted",
          )}
        >
          {evaluated.statusText}
        </small>
      ) : evaluated.showRevertHint ? (
        <small
          id={hintId}
          data-role="message-editor-revert-hint"
          className="message-editor-hint message-editor-revert-hint m-0 inline-flex min-w-0 flex-1 items-start gap-[5px] text-[length:var(--control-font-size-sm,0.85714rem)] leading-[1.45] text-[color:var(--warning-text,var(--warning))] [overflow-wrap:anywhere]"
        >
          <span className="message-editor-hint-icon inline-flex h-[1.45em] shrink-0 items-center justify-center" aria-hidden="true">
            <Icon name="alertTriangle" size="1em" className="shrink-0" />
          </span>
          <span>提交会回退本轮已修改的文件</span>
        </small>
      ) : versions.length > 1 ? (
        <div
          data-role="message-edit-version-switcher"
          className="mr-auto inline-flex shrink-0 items-center gap-1 text-[length:var(--menu-description-font-size,11px)] text-muted"
        >
          <button
            type="button"
            aria-label="上一历史版本"
            disabled={evaluated.locked || activeVersionIndex <= 0}
            onClick={() => onSelectVersion(activeVersionIndex - 1)}
            className="elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[5px] border-0 bg-transparent text-muted hover:bg-hover disabled:opacity-35"
          >
            <Icon name="chevronLeft" size={13} />
          </button>
          <Badge variant="neutral" size="sm">
            版本 {activeVersionIndex + 1}/{versions.length}
          </Badge>
          <button
            type="button"
            aria-label="下一历史版本"
            disabled={evaluated.locked || activeVersionIndex >= versions.length - 1}
            onClick={() => onSelectVersion(activeVersionIndex + 1)}
            className="elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[5px] border-0 bg-transparent text-muted hover:bg-hover disabled:opacity-35"
          >
            <Icon name="chevronRight" size={13} />
          </button>
        </div>
      ) : null}

      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          compact
          aria-label="取消编辑消息"
          disabled={evaluated.cancelDisabled}
          onClick={onCancel}
          className="message-editor-cancel"
        >
          取消
        </Button>
        <Button
          type="submit"
          variant="primary"
          size="sm"
          compact
          aria-label={evaluated.sendAriaLabel}
          aria-busy={buttonLoading ? "true" : undefined}
          aria-describedby={describedBy || undefined}
          disabled={evaluated.sendDisabled}
          className="message-editor-send relative"
        >
          <span className={cn(buttonLoading && "invisible")}>发送</span>
          {buttonLoading ? (
            <span className="pointer-events-none absolute inset-0 inline-flex items-center justify-center">
              <Spinner size={14} data-icon="sessionActive" />
            </span>
          ) : null}
        </Button>
      </div>
    </div>
  );
}

function runMessageEditTextareaKeyDown(params: {
  readonly event: KeyboardEvent<HTMLTextAreaElement>;
  readonly el: HTMLTextAreaElement | null;
  readonly sendShortcut: NonNullable<MessageEditInlineProps["sendShortcut"]>;
  readonly locked: boolean;
  readonly inputReadOnly: boolean;
  readonly isAndroidContainer: boolean;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
  readonly onManualNewline: (nextValue: string) => void;
}): void {
  const { event, el, sendShortcut, locked, inputReadOnly, isAndroidContainer, onCancel, onSubmit, onManualNewline } = params;
  const action = resolveMessageEditKeyAction(
    {
      key: event.key,
      keyCode: event.keyCode || event.nativeEvent.keyCode,
      isComposing: event.nativeEvent.isComposing,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
    },
    {
      sendShortcut,
      locked,
      isAndroidContainer,
      touchOnly: isTouchOnlyShortcutEnvironment(),
      isAppleTouch: isAppleTouchShortcutPlatform(),
      inputReadOnly: Boolean(el?.readOnly ?? inputReadOnly),
      inputDisabled: Boolean(el?.disabled),
      resolveSendShortcut: resolveSendShortcutAction,
    },
  );

  if (action === "ime-ignore" || action === "none" || action === "newline-native") return;
  if (action === "cancel") {
    event.preventDefault();
    onCancel();
    return;
  }
  if (action === "send") {
    event.preventDefault();
    onSubmit();
    return;
  }
  if (action === "ignore" || action === "newline-blocked") {
    event.preventDefault();
    return;
  }
  if (action === "newline-manual") {
    // 按 6072e9be6 恢复（LP-0629）：旧位置 assets/harness/features/messages/message-edit.js:1047-1063
    // 原生 <textarea> 不会对 Ctrl/⌘ + Enter 自动插入换行，手动在选区处插入 \n 并保留撤销栈。
    event.preventDefault();
    if (!el || el.readOnly || el.disabled) return;
    const inserted = typeof document !== "undefined" && typeof document.execCommand === "function" && document.execCommand("insertText", false, "\n");
    if (!inserted) {
      const start = Number.isInteger(el.selectionStart) ? el.selectionStart : el.value.length;
      const end = Number.isInteger(el.selectionEnd) ? el.selectionEnd : start;
      el.setRangeText("\n", start, end, "end");
    }
    onManualNewline(el.value);
  }
}
