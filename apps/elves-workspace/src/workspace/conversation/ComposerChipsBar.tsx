import { Button, Icon, type IconName, PopoverContent, PopoverRoot, PopoverTrigger, cn } from "@elves/ui";
import { useState } from "react";
import { quoteDisplayLabel, quoteIconName } from "./composerFileMentions";
import type { FileMentionChip, InlineQuoteChip, SkillChip, TopQuoteCard } from "./conversationCoreModel";

export interface ComposerChipsBarProps {
  readonly fileMentions: readonly FileMentionChip[];
  readonly skills: readonly SkillChip[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly quotes: readonly TopQuoteCard[];
  readonly goalMode: boolean;
  readonly scheduledAtMs: number | null;
  readonly disabled: boolean;
  /** 是否已由 ProseMirror 编辑器承载 5 类行内原子芯片；为 true 时严禁在编辑器外重复渲染行内芯片（C-06） */
  readonly hasProseMirror?: boolean;
  /** 审批/问答展开导致的输入区紧凑态：顶部引用条折叠为单枚汇总胶囊（C-05） */
  readonly compactForDock?: boolean;
  readonly onRemoveFileMention?: (path: string) => void;
  readonly onRemoveSkill?: (skill: SkillChip) => void;
  readonly onRemoveInlineQuote?: (quoteId: string) => void;
  readonly onRemoveQuote?: (quoteId: string) => void;
  readonly onClearAllQuotes?: () => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onExpandCompactQuotes?: () => void;
  readonly onClearGoalMode?: () => void;
  readonly onClearScheduledAt?: () => void;
}

function formatScheduledTimeLabel(ms: number): string {
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function mapQuoteChipIcon(quote: TopQuoteCard): IconName {
  const raw = quoteIconName({ kind: quote.kind, path: quote.sourcePath, fileKind: quote.fileKind });
  if (raw === "folder") return "folderClosed";
  if (raw === "document" || raw === "fileChange") return "file";
  if (raw === "code") return "terminal";
  return "quote";
}

function quoteIconToneClass(quote: TopQuoteCard): string {
  if (quote.role === "error") return "text-danger-text";
  if (quote.kind === "diff") return "text-warning-text";
  if (quote.kind === "file" || quote.kind === "workspaceFile" || quote.kind === "code") return "text-accent-text";
  return "text-muted";
}

function TopQuotePill({
  quote,
  disabled,
  onJumpToQuoteSource,
  onRemoveQuote,
}: {
  readonly quote: TopQuoteCard;
  readonly disabled: boolean;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onRemoveQuote?: (quoteId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const label = quoteDisplayLabel(quote);
  const isMono = Boolean(quote.sourcePath || quote.kind === "code");
  const iconName = mapQuoteChipIcon(quote);
  const iconTone = quoteIconToneClass(quote);
  const canLocate = Boolean(onJumpToQuoteSource && (quote.sourceMessageId || quote.sourcePath));
  const isCodeBody = quote.kind === "code" || quote.kind === "file" || quote.kind === "diff";

  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <div
        data-role="top-quote-card"
        data-kind={quote.kind}
        data-role-source={quote.role || undefined}
        className={cn(
          "quote-pill inline-flex min-h-[28px] max-w-[min(100%,220px)] shrink-0 items-center rounded-[8px] border border-line",
          "bg-[color-mix(in_srgb,var(--text)_4%,var(--composer-bg,var(--side)))] text-[length:var(--control-font-size-sm,12px)] leading-[1.35] text-fg",
          "transition-[border-color,background-color] duration-120 hover:border-[color-mix(in_srgb,var(--text)_24%,var(--line))] hover:bg-[color-mix(in_srgb,var(--text)_7%,var(--composer-bg,var(--side)))]",
          "max-[760px]:min-h-[32px] max-[760px]:max-w-[min(100%,140px)] motion-reduce:transition-none",
        )}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              title={quote.sourcePath || label}
              aria-label={`预览引用 ${label}`}
              className={cn(
                "quote-pill-main elves-focus-ring inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-l-[7px] border-0 bg-transparent py-1 pr-1.5 pl-2 text-left text-inherit max-[760px]:min-h-[32px]",
                open && "is-previewing bg-hover",
              )}
            >
              <Icon name={iconName} size={14} className={cn("quote-pill-icon shrink-0", iconTone)} />
              {/* 用户要求（2026-12-18 15:30）：引用标签取消 "..." 省略号，改为 .quote-pill-label 20px 右侧透明度渐隐（溢出时生效，不淡化右侧 × 按钮）。 */}
              <span className={cn("quote-pill-label min-w-0 flex-[0_1_auto] overflow-hidden whitespace-nowrap font-medium", isMono && "is-mono font-mono")}>
                {label}
              </span>
            </button>
          }
        />

        {onRemoveQuote ? (
          <button
            type="button"
            disabled={disabled}
            aria-label={`移除引用：${label}`}
            onClick={event => {
              event.stopPropagation();
              setOpen(false);
              onRemoveQuote(quote.id);
            }}
            className="quote-pill-rm elves-focus-ring relative inline-flex min-h-[26px] w-6 shrink-0 cursor-pointer items-center justify-center rounded-r-[7px] border-0 border-l border-[color-mix(in_srgb,var(--line)_65%,transparent)] bg-transparent p-0 text-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 max-[760px]:min-h-[32px] max-[760px]:w-8"
          >
            <Icon name="close" size={12} />
          </button>
        ) : null}
      </div>

      <PopoverContent
        side="top"
        align="start"
        data-role="quote-preview-popover"
        className="quote-preview-popover w-[min(420px,calc(100vw-16px))] overflow-hidden rounded-[12px] border border-line bg-control p-0 text-fg shadow-[0_12px_32px_rgba(0,0,0,0.18)]"
      >
        <div className="quote-preview-header flex items-center justify-between gap-2 border-b border-menu-divider bg-[color-mix(in_srgb,var(--text)_3%,var(--control-bg,var(--side)))] px-3 py-2.5">
          <div className="quote-preview-title-wrap flex min-w-0 flex-1 items-center gap-1.5">
            <Icon name={iconName} size={14} className={cn("quote-preview-icon shrink-0", iconTone)} />
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="quote-preview-title truncate text-[length:var(--control-font-size-sm,12px)] font-semibold text-fg">{quote.title || label}</span>
              {quote.sourcePath ? (
                <span className="quote-preview-path truncate font-mono text-[length:var(--menu-description-font-size,11px)] text-muted">
                  {quote.sourcePath}
                  {quote.lineRange ? `:${quote.lineRange}` : ""}
                </span>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭引用预览"
            onClick={() => setOpen(false)}
            className="quote-preview-close elves-focus-ring inline-flex h-[26px] w-[26px] shrink-0 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg max-[760px]:h-8 max-[760px]:w-8"
          >
            <Icon name="close" size={13} />
          </button>
        </div>

        <div className="quote-preview-body max-h-[min(280px,42dvh)] overflow-y-auto px-3 py-2.5">
          {isCodeBody ? (
            <pre className="quote-preview-code m-0 font-mono text-[length:var(--control-font-size-sm,12px)] leading-[1.55] break-words whitespace-pre-wrap text-fg select-text">
              {quote.text || quote.preview || ""}
            </pre>
          ) : (
            <p className="quote-preview-text m-0 text-[length:var(--control-font-size-sm,12px)] leading-[1.6] break-words whitespace-pre-wrap text-fg select-text">
              {quote.text || quote.preview || ""}
            </p>
          )}
        </div>

        {canLocate || onRemoveQuote ? (
          <div className="quote-preview-actions flex items-center justify-end gap-1.5 border-t border-menu-divider bg-[color-mix(in_srgb,var(--text)_2%,var(--control-bg,var(--side)))] px-3 py-2">
            {canLocate ? (
              <Button
                variant="text"
                size="sm"
                compact
                onClick={() => {
                  setOpen(false);
                  onJumpToQuoteSource?.(quote);
                }}
              >
                定位原位置
              </Button>
            ) : null}
            {onRemoveQuote ? (
              <Button
                variant="text"
                size="sm"
                compact
                disabled={disabled}
                className="text-danger-text"
                onClick={() => {
                  setOpen(false);
                  onRemoveQuote(quote.id);
                }}
              >
                移除
              </Button>
            ) : null}
          </div>
        ) : null}
      </PopoverContent>
    </PopoverRoot>
  );
}

function ComposerQuotesStrip({
  quotes,
  disabled,
  compactForDock,
  onJumpToQuoteSource,
  onRemoveQuote,
  onClearAllQuotes,
  onExpandCompactQuotes,
}: {
  readonly quotes: readonly TopQuoteCard[];
  readonly disabled: boolean;
  readonly compactForDock: boolean;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onRemoveQuote?: (quoteId: string) => void;
  readonly onClearAllQuotes?: () => void;
  readonly onExpandCompactQuotes?: () => void;
}) {
  if (quotes.length === 0) return null;

  if (compactForDock) {
    return (
      <div data-role="composer-quotes-strip" className="composer-context-bar is-compact-summary mb-0.5 flex flex-nowrap items-center overflow-hidden pb-1">
        <button
          type="button"
          data-role="quote-compact-summary-pill"
          onClick={() => onExpandCompactQuotes?.()}
          className="quote-compact-summary-pill elves-focus-ring inline-flex min-h-[24px] max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-line bg-[color-mix(in_srgb,var(--text)_5%,var(--composer-bg,var(--side)))] px-2 py-0.5 text-[length:var(--control-font-size-sm,12px)] text-fg hover:bg-hover max-[760px]:min-h-[32px]"
        >
          <Icon name="quote" size={12} className="shrink-0 text-muted" />
          <span className="truncate">已引用 {quotes.length} 处</span>
        </button>
      </div>
    );
  }

  const handleClearAll = () => {
    if (onClearAllQuotes) {
      onClearAllQuotes();
      return;
    }
    if (onRemoveQuote) {
      for (const q of quotes) onRemoveQuote(q.id);
    }
  };

  return (
    <div
      data-role="composer-quotes-strip"
      className="composer-context-bar mb-2 flex min-w-0 max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto overflow-y-hidden overscroll-x-contain"
    >
      {quotes.map(quote => (
        <TopQuotePill key={quote.id} quote={quote} disabled={disabled} onJumpToQuoteSource={onJumpToQuoteSource} onRemoveQuote={onRemoveQuote} />
      ))}

      {quotes.length >= 2 && (onClearAllQuotes || onRemoveQuote) ? (
        <button
          type="button"
          data-role="quote-clear-all"
          disabled={disabled}
          onClick={handleClearAll}
          className="quote-clear-all elves-focus-ring min-h-[28px] shrink-0 cursor-pointer rounded-[6px] border-0 bg-transparent px-2 py-1 text-[length:var(--control-font-size-sm,12px)] whitespace-nowrap text-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 max-[760px]:min-h-[32px]"
        >
          全部清除
        </button>
      ) : null}
    </div>
  );
}

function InlineQuotePreviewChip({
  quote,
  disabled,
  onRemoveInlineQuote,
}: {
  readonly quote: InlineQuoteChip;
  readonly disabled: boolean;
  readonly onRemoveInlineQuote?: (quoteId: string) => void;
}) {
  return (
    <PopoverRoot>
      <span
        data-inline-quote-id={quote.id}
        className="inline-flex h-6 max-w-[200px] items-center gap-1 rounded-[6px] border border-line bg-side pr-1 pl-2 text-[length:var(--menu-description-font-size,11px)] text-fg-secondary select-none max-[760px]:max-w-[140px]"
      >
        <PopoverTrigger className="elves-focus-ring flex min-w-0 cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-left text-inherit">
          <Icon name={quote.kind === "code" ? "terminal" : "quote"} size={11} className="shrink-0 text-muted" />
          <span className={cn("truncate", quote.kind === "code" && "font-mono")}>{quote.text}</span>
        </PopoverTrigger>
        {onRemoveInlineQuote ? (
          <button
            type="button"
            disabled={disabled}
            aria-label={`移除行内引用：${quote.text}`}
            onClick={() => onRemoveInlineQuote(quote.id)}
            className="elves-focus-ring inline-grid h-4 w-4 shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-hover hover:text-fg"
          >
            <Icon name="close" size={10} />
          </button>
        ) : null}
      </span>
      <PopoverContent side="top" align="start" className="w-[280px] p-3">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[length:var(--menu-description-font-size,11px)] font-medium text-muted">
              {quote.kind === "code" ? "代码引用预览" : "行内引用预览"}
            </span>
            {onRemoveInlineQuote ? (
              <button
                type="button"
                disabled={disabled}
                onClick={() => onRemoveInlineQuote(quote.id)}
                className="elves-focus-ring cursor-pointer border-0 bg-transparent p-0 text-[length:var(--menu-description-font-size,11px)] text-danger-text hover:underline"
              >
                移除此引用
              </button>
            ) : null}
          </div>
          <p
            className={cn(
              "m-0 max-h-36 overflow-y-auto break-words leading-[1.45] text-fg select-text",
              quote.kind === "code" ? "font-mono text-[length:var(--code-font-size,12px)]" : "text-[length:var(--control-font-size-sm,12px)]",
            )}
          >
            {quote.text}
          </p>
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}

/**
 * 输入区顶部引用胶囊栏与纯文本降级行内芯片栏（C-05 + C-06 + D-Quote，与 ComposerAttachmentsBar 物理分离）：
 * - 用户拍板 OPT-011（2026-12-08 方案 B）：顶部引用条采用单行横滚 `.composer-context-bar` + 分裂式 `.quote-pill`（PC 最大 220px / 手机 140px），
 *   点击打开预览浮层，>=2 条时显示「全部清除」，审批紧凑态折叠为单枚汇总胶囊；
 * - C-06：当 `hasProseMirror` 为 true 时，5 类行内原子芯片（目标 / 定时 / `@file` / Skill / 行内短引用）完全由 ProseMirror 文档内部渲染，
 *   此处严禁在编辑器外重复渲染；仅纯 `<textarea>` 回退模式保留外部芯片兜底。
 */
export function ComposerChipsBar({
  fileMentions,
  skills,
  inlineQuotes,
  quotes,
  goalMode,
  scheduledAtMs,
  disabled,
  hasProseMirror = false,
  compactForDock = false,
  onRemoveFileMention,
  onRemoveSkill,
  onRemoveInlineQuote,
  onRemoveQuote,
  onClearAllQuotes,
  onJumpToQuoteSource,
  onExpandCompactQuotes,
  onClearGoalMode,
  onClearScheduledAt,
}: ComposerChipsBarProps) {
  const showFallbackInlineChips =
    !hasProseMirror && (goalMode || (scheduledAtMs !== null && scheduledAtMs > 0) || fileMentions.length > 0 || skills.length > 0 || inlineQuotes.length > 0);

  if (quotes.length === 0 && !showFallbackInlineChips) return null;

  return (
    <div data-role="composer-chip-strip" className="flex min-w-0 flex-col">
      <ComposerQuotesStrip
        quotes={quotes}
        disabled={disabled}
        compactForDock={compactForDock}
        onJumpToQuoteSource={onJumpToQuoteSource}
        onRemoveQuote={onRemoveQuote}
        onClearAllQuotes={onClearAllQuotes}
        onExpandCompactQuotes={onExpandCompactQuotes}
      />

      {showFallbackInlineChips ? (
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          {goalMode ? (
            <span
              data-role="composer-goal-chip"
              className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-accent-solid/35 bg-accent-solid/12 px-2 text-[length:var(--menu-description-font-size,11px)] font-medium text-accent-text select-none"
            >
              <Icon name="target" size={12} />
              <span>目标</span>
              {onClearGoalMode ? (
                <button
                  type="button"
                  disabled={disabled}
                  aria-label="取消目标模式"
                  onClick={onClearGoalMode}
                  className="elves-focus-ring ml-0.5 inline-grid h-4 w-4 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-current hover:bg-hover"
                >
                  <Icon name="close" size={10} />
                </button>
              ) : null}
            </span>
          ) : null}

          {scheduledAtMs !== null && scheduledAtMs > 0 ? (
            <span
              data-role="composer-scheduled-chip"
              className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-line bg-side px-2 text-[length:var(--menu-description-font-size,11px)] font-medium text-fg-secondary select-none"
            >
              <Icon name="clock" size={12} />
              <span>定时发送 · {formatScheduledTimeLabel(scheduledAtMs)}</span>
              {onClearScheduledAt ? (
                <button
                  type="button"
                  disabled={disabled}
                  aria-label="取消定时发送"
                  onClick={onClearScheduledAt}
                  className="elves-focus-ring ml-0.5 inline-grid h-4 w-4 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-hover hover:text-fg"
                >
                  <Icon name="close" size={10} />
                </button>
              ) : null}
            </span>
          ) : null}

          {fileMentions.map(item => {
            const baseName = item.path.split("/").at(-1) || item.path;
            const title = item.projectName ? `${item.projectName} · ${item.path}` : item.path;
            return (
              <span
                key={`${item.projectId ?? ""}:${item.path}`}
                title={title}
                data-file-mention-path={item.path}
                data-file-mention-unresolved={item.unresolved ? "true" : undefined}
                className={cn(
                  "inline-flex h-6 max-w-[200px] items-center gap-1 rounded-[6px] border border-line bg-side px-2 text-[length:var(--menu-description-font-size,11px)] text-fg select-none max-[760px]:max-w-[140px]",
                  item.unresolved && "opacity-55",
                )}
              >
                <Icon name={item.isDir ? "folderClosed" : "file"} size={12} className="text-info" />
                <span className="truncate">{item.isDir ? `${baseName}/` : baseName}</span>
                {onRemoveFileMention ? (
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={`移除文件引用 ${baseName}`}
                    onClick={() => onRemoveFileMention(item.path)}
                    className="elves-focus-ring inline-grid h-4 w-4 shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-hover hover:text-fg"
                  >
                    <Icon name="close" size={10} />
                  </button>
                ) : null}
              </span>
            );
          })}

          {skills.map(skill => {
            const label = skill.displayName || skill.name;
            const unresolved = skill.unresolved || !skill.path;
            return (
              <span
                key={`${skill.name}:${skill.path}`}
                title={unresolved ? `${label}（当前项目或实例不可用，发送时自动忽略）` : label}
                data-skill-name={skill.name}
                data-skill-unresolved={unresolved ? "true" : undefined}
                className={cn(
                  "inline-flex h-6 max-w-[200px] items-center gap-1 rounded-[6px] border border-line bg-side px-2 text-[length:var(--menu-description-font-size,11px)] text-fg select-none",
                  unresolved && "opacity-50",
                )}
              >
                <Icon name="sparkles" size={12} className="text-accent-text" />
                <span className="truncate">{label}</span>
                {onRemoveSkill ? (
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={`移除技能 ${label}`}
                    onClick={() => onRemoveSkill(skill)}
                    className="elves-focus-ring inline-grid h-4 w-4 shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-hover hover:text-fg"
                  >
                    <Icon name="close" size={10} />
                  </button>
                ) : null}
              </span>
            );
          })}

          {inlineQuotes.map(quote => (
            <InlineQuotePreviewChip key={quote.id} quote={quote} disabled={disabled} onRemoveInlineQuote={onRemoveInlineQuote} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
