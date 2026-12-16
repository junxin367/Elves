import { Badge, Button, Icon, Spinner, cn } from "@elves/ui";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { InlineQuoteChip, TopQuoteCard, TranscriptItem } from "./conversationCoreModel";
import { extractEditableQuotesFromMessage } from "./transcriptFeaturesModel";

export interface MessageEditSavePayload {
  readonly item: TranscriptItem;
  readonly text: string;
  readonly quotes: readonly TopQuoteCard[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
}

export interface MessageEditInlineProps {
  readonly item: TranscriptItem;
  readonly sendShortcut?: "enter" | "ctrl_enter";
  readonly submitting?: boolean;
  /** 当对接引擎编辑提交会回退工作区文件（如 Antigravity /rewind）时为 true，在按钮行左侧给出明确提示 */
  readonly revertsFiles?: boolean;
  /** 外部注入的状态或错误文案（如 AGY 首次引导提示或提交失败说明）；存在时替代左侧回退提示 */
  readonly statusMessage?: string;
  readonly isErrorStatus?: boolean;
  readonly onSave: (payload: MessageEditSavePayload) => void;
  readonly onCancel: () => void;
  readonly onSwitchVersion?: (item: TranscriptItem, versionIndex: number) => void;
  readonly className?: string;
}

function isGoalCommandWithQuotes(text: string, quoteCount: number): boolean {
  if (quoteCount <= 0) return false;
  return /^\/goal(?:\s|$)/iu.test(text.trim());
}

/**
 * 行内用户消息原地编辑组件（对齐 message-edit.js:380,812,816,838,952,989,1002,1258,1286 & conversation.css:1034,1638,1645）：
 * - 用户要求（message-edit.js:380,1258,1286）：Codex / Claude / Antigravity 编辑历史消息确认送达后不走清屏重载，
 *   保持编辑位置之前的全部历史轮次原位可见，同一帧内原位移除编辑框及后续旧分支并展示新正文，详情同步完成后立即解锁、侧栏后台异步刷新；
 * - 用户要求（message-edit.js:812）：历史消息行内编辑同样拦截 `/goal` + 引用组合，禁用发送并在状态行给出明确提示；
 * - 用户要求（message-edit.js:816）：纯图片或纯音频/视频/PDF/文件附件消息（无文字正文）在历史行内编辑时同样允许直接重发；
 * - 用户要求（message-edit.js:838,989）：提交期间启用按钮锁宽 loading 态并同步使用方案 B 星轨彗星（sessionActive）；
 * - 用户要求（message-edit.js:952,1002 & conversation.css:1034）：当所对接引擎编辑提交会回退工作区文件（如 Antigravity /rewind）时，
 *   在按钮行左侧以 --warning-text（>=4.5:1）与独立首行等高容器 .message-editor-hint-icon 明确提示，操作行单行不折行；存在状态/错误文本时让位于状态提示；
 * - 用户要求（conversation.css:1638,1645）：行内编辑框引用胶囊栏单行横向滚动、桌面 max-w 220px / 手机 max-w 140px，胶囊与清空按钮 flex-none 不压缩。
 */
export function MessageEditInline({
  item,
  sendShortcut = "ctrl_enter",
  submitting = false,
  revertsFiles = false,
  statusMessage = "",
  isErrorStatus = false,
  onSave,
  onCancel,
  onSwitchVersion,
  className,
}: MessageEditInlineProps) {
  const extracted = useMemo(() => extractEditableQuotesFromMessage(item), [item]);
  const [text, setText] = useState(extracted.promptText);
  const [quotes, setQuotes] = useState<readonly TopQuoteCard[]>(extracted.topQuotes);
  const [inlineQuotes, setInlineQuotes] = useState<readonly InlineQuoteChip[]>(extracted.inlineQuotes);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setText(extracted.promptText);
    setQuotes(extracted.topQuotes);
    setInlineQuotes(extracted.inlineQuotes);
  }, [extracted]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [item.id]);

  const versions = item.editVersions ?? [];
  const activeVersionIndex = item.activeVersionIndex ?? Math.max(0, versions.length - 1);
  const totalQuotes = quotes.length + inlineQuotes.length;
  const goalQuoteConflict = isGoalCommandWithQuotes(text, totalQuotes);
  const hasRetainedMediaOrFiles = Boolean((item.media?.length ?? 0) > 0 || (item.attachments?.length ?? 0) > 0 || (item.fileMentions?.length ?? 0) > 0);
  const canSubmit = !submitting && !goalQuoteConflict && (text.trim().length > 0 || totalQuotes > 0 || hasRetainedMediaOrFiles);
  const effectiveStatus = goalQuoteConflict ? "目标模式（/goal）不能同时附带引用，请先移除引用或去掉 /goal 前缀" : statusMessage;
  const effectiveError = goalQuoteConflict || isErrorStatus;

  const handleSubmit = () => {
    if (!canSubmit) return;
    onSave({ item, text, quotes, inlineQuotes });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key === "Enter") {
      const shouldSend =
        sendShortcut === "enter" ? !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey : (event.ctrlKey || event.metaKey) && !event.altKey;
      if (shouldSend) {
        event.preventDefault();
        handleSubmit();
      }
    }
  };

  return (
    <div
      data-role="message-edit-inline"
      data-message-id={item.id}
      data-reverts-files={revertsFiles ? "true" : "false"}
      className={cn("flex w-full flex-col gap-2 rounded-[14px] border border-focus-ring bg-composer p-3 text-fg", className)}
    >
      {/* 脱壳还原后的顶部引用胶囊栏：单行横向滚动，桌面最大宽 220px、手机 <=760px 收紧至 140px */}
      {quotes.length > 0 ? (
        <div
          data-role="edit-unwrapped-quotes"
          className="composer-quotes-bar flex max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto [scrollbar-width:thin]"
        >
          {quotes.map(quote => (
            <div
              key={quote.id}
              data-role="edit-quote-pill"
              className="quote-pill flex h-7 max-w-[220px] max-[760px]:max-w-[140px] flex-none items-center gap-1.5 rounded-[8px] border border-line bg-[color-mix(in_srgb,var(--text)_4%,var(--composer-bg))] px-2 text-[length:var(--control-font-size-sm,12px)]"
            >
              <span className="min-w-0 flex-1 truncate text-fg-secondary">
                {quote.sourcePath ? `${quote.sourcePath}${quote.lineRange ? ` ${quote.lineRange}` : ""}` : quote.text || quote.title || "引用内容"}
              </span>
              <button
                type="button"
                disabled={submitting}
                aria-label={`移除引用：${quote.title || quote.sourcePath || quote.id}`}
                onClick={() => setQuotes(prev => prev.filter(entry => entry.id !== quote.id))}
                className="elves-focus-ring inline-grid h-5 w-5 flex-none cursor-pointer place-items-center rounded-[5px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg disabled:opacity-45"
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          ))}
          {quotes.length > 1 ? (
            <button
              type="button"
              disabled={submitting}
              onClick={() => setQuotes([])}
              className="elves-focus-ring flex-none cursor-pointer rounded-[6px] border-0 bg-transparent px-1.5 py-1 text-[length:var(--menu-description-font-size,11px)] text-muted hover:bg-hover hover:text-fg disabled:opacity-40"
            >
              清空引用
            </button>
          ) : null}
        </div>
      ) : null}

      {inlineQuotes.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {inlineQuotes.map(iq => (
            <span
              key={iq.id}
              className="inline-flex h-[22px] max-w-[200px] max-[760px]:max-w-[140px] items-center gap-1 rounded-[6px] border border-line bg-side px-2 text-[length:var(--menu-description-font-size,11px)] text-fg-secondary"
            >
              <span className="truncate">{iq.text}</span>
              <button
                type="button"
                disabled={submitting}
                aria-label={`移除行内引用：${iq.text}`}
                onClick={() => setInlineQuotes(prev => prev.filter(entry => entry.id !== iq.id))}
                className="elves-focus-ring inline-grid h-4 w-4 shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-hover"
              >
                <Icon name="close" size={10} />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      <textarea
        ref={textareaRef}
        aria-label="编辑消息内容"
        value={text}
        disabled={submitting}
        rows={3}
        onChange={event => setText(event.target.value)}
        onKeyDown={handleKeyDown}
        className="w-full resize-y rounded-[8px] border border-line bg-bg px-2.5 py-2 font-sans text-[length:var(--font-size,14px)] leading-[1.5] text-fg outline-none focus:border-focus-ring disabled:opacity-50"
      />

      {/* 操作行严格保持单行不折行（flex-nowrap），左侧承载回退文件警告或状态文本，右侧固定取消/保存按钮 */}
      <div className="message-editor-actions flex flex-nowrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {effectiveStatus ? (
            <span
              role="status"
              data-role="message-editor-status"
              className={cn(
                "message-editor-status truncate text-[length:var(--menu-description-font-size,11px)] leading-[1.45] select-text",
                effectiveError ? "text-danger-text" : "text-muted",
              )}
            >
              {effectiveStatus}
            </span>
          ) : revertsFiles ? (
            <span
              data-role="message-editor-revert-hint"
              className="message-editor-revert-hint inline-flex min-w-0 items-start gap-1 text-[length:var(--menu-description-font-size,11px)] leading-[1.45] text-warning-text"
            >
              <span className="message-editor-hint-icon inline-flex h-[1.45em] shrink-0 items-center justify-center" aria-hidden="true">
                <Icon name="alertTriangle" size={12} />
              </span>
              <span className="truncate">提交会回退本轮已修改的文件</span>
            </span>
          ) : versions.length > 1 ? (
            <div
              data-role="message-edit-version-switcher"
              className="inline-flex shrink-0 items-center gap-1 text-[length:var(--menu-description-font-size,11px)] text-muted"
            >
              <button
                type="button"
                aria-label="上一历史版本"
                disabled={submitting || activeVersionIndex <= 0}
                onClick={() => {
                  const nextIdx = activeVersionIndex - 1;
                  const target = versions[nextIdx];
                  if (target) setText(target.text);
                  onSwitchVersion?.(item, nextIdx);
                }}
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
                disabled={submitting || activeVersionIndex >= versions.length - 1}
                onClick={() => {
                  const nextIdx = activeVersionIndex + 1;
                  const target = versions[nextIdx];
                  if (target) setText(target.text);
                  onSwitchVersion?.(item, nextIdx);
                }}
                className="elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[5px] border-0 bg-transparent text-muted hover:bg-hover disabled:opacity-35"
              >
                <Icon name="chevronRight" size={13} />
              </button>
            </div>
          ) : (
            <span className="truncate text-[length:var(--menu-description-font-size,11px)] leading-[1.45] text-muted">修改后将从此处重新发送</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button variant="ghost" size="sm" disabled={submitting} onClick={onCancel}>
            取消
          </Button>
          <Button variant="primary" size="sm" disabled={!canSubmit} aria-busy={submitting || undefined} onClick={handleSubmit} className="relative">
            <span className={cn(submitting && "invisible")}>保存并重发</span>
            {submitting ? (
              <span className="pointer-events-none absolute inset-0 inline-flex items-center justify-center">
                <Spinner size={14} data-icon="sessionActive" />
              </span>
            ) : null}
          </Button>
        </div>
      </div>
    </div>
  );
}
