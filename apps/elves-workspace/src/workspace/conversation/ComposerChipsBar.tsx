import { Icon, PopoverContent, PopoverRoot, PopoverTrigger, cn } from "@elves/ui";
import type { FileMentionChip, InlineQuoteChip, SkillChip, TopQuoteCard } from "./conversationCoreModel";

export interface ComposerChipsBarProps {
  readonly fileMentions: readonly FileMentionChip[];
  readonly skills: readonly SkillChip[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly quotes: readonly TopQuoteCard[];
  readonly goalMode: boolean;
  readonly scheduledAtMs: number | null;
  readonly disabled: boolean;
  readonly onRemoveFileMention?: (path: string) => void;
  readonly onRemoveSkill?: (skill: SkillChip) => void;
  readonly onRemoveInlineQuote?: (quoteId: string) => void;
  readonly onRemoveQuote?: (quoteId: string) => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onClearGoalMode?: () => void;
  readonly onClearScheduledAt?: () => void;
}

function formatScheduledTimeLabel(ms: number): string {
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function ComposerQuotesStrip({
  quotes,
  disabled,
  onJumpToQuoteSource,
  onRemoveQuote,
}: {
  readonly quotes: readonly TopQuoteCard[];
  readonly disabled: boolean;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onRemoveQuote?: (quoteId: string) => void;
}) {
  if (quotes.length === 0) return null;
  return (
    <div data-role="composer-quotes-strip" className="flex flex-col gap-1">
      {quotes.map(quote => (
        <div
          key={quote.id}
          data-role="top-quote-card"
          className="flex items-start justify-between gap-2 rounded-[8px] border border-line bg-side px-2.5 py-1.5 text-[length:var(--control-font-size-sm,12px)]"
        >
          <button
            type="button"
            disabled={!onJumpToQuoteSource}
            onClick={() => onJumpToQuoteSource?.(quote)}
            className="elves-focus-ring flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 border-0 bg-transparent p-0 text-left disabled:cursor-default"
          >
            <span className="flex items-center gap-1.5 text-[length:var(--menu-description-font-size,11px)] font-medium text-muted">
              <Icon name={quote.kind === "file" || quote.kind === "diff" || quote.kind === "workspaceFile" ? "file" : "info"} size={12} />
              <span className="truncate">{quote.title || quote.sourcePath || "引用内容"}</span>
              {quote.lineRange ? <span className="shrink-0 tabular-nums">{quote.lineRange}</span> : null}
            </span>
            <span className="line-clamp-2 break-words text-fg-secondary select-text">{quote.text}</span>
          </button>
          {onRemoveQuote ? (
            <button
              type="button"
              disabled={disabled}
              aria-label={`移除引用：${quote.title || quote.text.slice(0, 20)}`}
              onClick={() => onRemoveQuote(quote.id)}
              className="elves-focus-ring inline-grid h-5 w-5 shrink-0 cursor-pointer place-items-center rounded-[5px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg disabled:opacity-40"
            >
              <Icon name="close" size={12} />
            </button>
          ) : null}
        </div>
      ))}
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
        className="inline-flex h-6 max-w-[220px] items-center gap-1 rounded-[6px] border border-line bg-side pr-1 pl-2 text-[length:var(--menu-description-font-size,11px)] text-fg-secondary select-none"
      >
        <PopoverTrigger className="elves-focus-ring flex min-w-0 cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-left text-inherit">
          <Icon name={quote.kind === "code" ? "terminal" : "info"} size={11} className="text-muted" />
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
          <p className={cn("m-0 max-h-36 overflow-y-auto break-words text-[12px] leading-[1.45] text-fg select-text", quote.kind === "code" && "font-mono")}>
            {quote.text}
          </p>
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}

/**
 * 输入区顶部引用卡片与行内原子芯片栏（与附件预览条 ComposerAttachmentsBar 物理分离）：
 * - 顶部渲染块级引用卡片（点击可定位原消息/文件行号）；
 * - 下方渲染目标模式、定时发送、@file、$skill 与行内短引用预览 Popover 芯片。
 */
export function ComposerChipsBar({
  fileMentions,
  skills,
  inlineQuotes,
  quotes,
  goalMode,
  scheduledAtMs,
  disabled,
  onRemoveFileMention,
  onRemoveSkill,
  onRemoveInlineQuote,
  onRemoveQuote,
  onJumpToQuoteSource,
  onClearGoalMode,
  onClearScheduledAt,
}: ComposerChipsBarProps) {
  const hasAny =
    quotes.length > 0 || fileMentions.length > 0 || skills.length > 0 || inlineQuotes.length > 0 || goalMode || (scheduledAtMs !== null && scheduledAtMs > 0);

  if (!hasAny) return null;

  return (
    <div data-role="composer-chip-strip" className="flex flex-col gap-1.5 px-3 pt-2.5">
      <ComposerQuotesStrip quotes={quotes} disabled={disabled} onJumpToQuoteSource={onJumpToQuoteSource} onRemoveQuote={onRemoveQuote} />

      {goalMode || (scheduledAtMs !== null && scheduledAtMs > 0) || fileMentions.length > 0 || skills.length > 0 || inlineQuotes.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {goalMode ? (
            <span
              data-role="composer-goal-chip"
              className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-accent-solid/35 bg-accent-solid/12 px-2 text-[length:var(--menu-description-font-size,11px)] font-medium text-accent-text select-none"
            >
              <Icon name="sparkles" size={12} />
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
                  "inline-flex h-6 max-w-[220px] items-center gap-1 rounded-[6px] border border-line bg-side px-2 text-[length:var(--menu-description-font-size,11px)] text-fg select-none",
                  item.unresolved && "opacity-55",
                )}
              >
                <Icon name={item.isDir ? "folder" : "file"} size={12} className="text-info" />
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
