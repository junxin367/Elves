import { Button, Icon, PopoverContent, PopoverRoot, PopoverTrigger, cn } from "@elves/ui";
import { type KeyboardEvent, useEffect, useState } from "react";
import { getSidebar } from "../../protocol/core/state";
import { ComposerHoverTooltip } from "./ComposerToolbarMenus";
import { resolveQuoteIconMeta } from "./UserMessageLayerParts";
import { quoteDisplayLabel } from "./composerFileMentions";
import type { FileMentionChip, InlineQuoteChip, SkillChip, TopQuoteCard } from "./conversationCoreModel";
import { installQuoteOverflowObserver } from "./quoteOverflowObserver";

/**
 * 按 6072e9be6 恢复（LP-0655）：旧位置 assets/harness/features/quotes/render.js:513-524。
 * 审批/问答展开紧凑态顶部引用汇总文案：单条显示「已引用：<摘录/文件名>」，多条显示「已引用 N 处内容」。
 */
export function formatCompactQuotesSummaryLabel(quotes: readonly TopQuoteCard[]): string {
  if (quotes.length === 1 && quotes[0]) {
    return `已引用：${quoteDisplayLabel(quotes[0])}`;
  }
  return `已引用 ${quotes.length} 处内容`;
}

/**
 * 按 6072e9be6 恢复（LP-0655）：旧位置 assets/harness/features/quotes/render.js:567-579。
 * 防止 Enter/Space 聚焦移除按钮时意外冒泡提交外层表单（OPT-010 联动约束），未禁用时同步关闭对应预览浮层并移除引用。
 */
export function handleQuoteRemoveKeyDown(
  event: Pick<KeyboardEvent<HTMLButtonElement>, "key" | "preventDefault" | "stopPropagation">,
  options: {
    readonly disabled: boolean;
    readonly onClosePreview: () => void;
    readonly onRemove: () => void;
  },
): boolean {
  if (event.key !== "Enter" && event.key !== " ") return false;
  event.preventDefault();
  event.stopPropagation();
  if (!options.disabled) {
    options.onClosePreview();
    options.onRemove();
  }
  return true;
}

/**
 * 按 6072e9be6 恢复（LP-0654）：旧位置 assets/harness/features/quotes/render.js:306-311。
 * 拼接引用预览头部的路径副标题（含跨项目来源项目名与可选行号区间）。
 */
export function formatQuotePreviewSubPath(
  quote: Pick<TopQuoteCard, "sourcePath" | "sourceProjectId" | "lineRange">,
  resolveProjectName?: (projectId: string) => string,
): string {
  const path = quote.sourcePath || "";
  if (!path) return "";
  const projName = quote.sourceProjectId ? (resolveProjectName?.(quote.sourceProjectId) ?? "") : "";
  const basePath = projName ? `${projName} · ${path}` : path;
  return quote.lineRange ? `${basePath}:${quote.lineRange}` : basePath;
}

/**
 * 按 6072e9be6 恢复（LP-0654）：旧位置 assets/harness/features/quotes/render.js:320-326。
 * 工作区整文件/目录引用的实时引用说明文案。
 */
export function formatWorkspaceFileQuoteDescription(quote: Pick<TopQuoteCard, "fileKind" | "sourcePath">): string {
  return quote.fileKind === "folder"
    ? `实时引用工作区目录：${quote.sourcePath || ""}（不拷贝磁盘副本）`
    : `实时引用工作区整文件：${quote.sourcePath || ""}（不拷贝磁盘副本）`;
}

export interface ComposerChipsBarProps {
  readonly fileMentions: readonly FileMentionChip[];
  readonly skills: readonly SkillChip[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly quotes: readonly TopQuoteCard[];
  readonly goalMode: boolean;
  readonly scheduledAtMs: number | null;
  readonly compactMode?: boolean;
  readonly disabled: boolean;
  /** 是否已由 ProseMirror 编辑器承载 6 类行内原子芯片；为 true 时严禁在编辑器外重复渲染行内芯片（C-06） */
  readonly hasProseMirror?: boolean;
  /** 审批/问答展开导致的输入区紧凑态：顶部引用条折叠为单枚汇总胶囊（C-05） */
  readonly compactForDock?: boolean;
  readonly onRemoveFileMention?: (path: string) => void;
  readonly onRemoveSkill?: (skill: SkillChip) => void;
  readonly onRemoveInlineQuote?: (quoteId: string) => void;
  readonly onRemoveQuote?: (quoteId: string) => void;
  readonly onClearAllQuotes?: () => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly resolveProjectName?: (projectId: string) => string;
  readonly onExpandCompactQuotes?: () => void;
  readonly onClearGoalMode?: () => void;
  readonly onClearScheduledAt?: () => void;
  readonly onClearCompactMode?: () => void;
}

function formatScheduledTimeLabel(ms: number): string {
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function TopQuotePill({
  quote,
  disabled,
  closePreviewSignal = 0,
  resolveProjectName,
  onJumpToQuoteSource,
  onRemoveQuote,
}: {
  readonly quote: TopQuoteCard;
  readonly disabled: boolean;
  readonly closePreviewSignal?: number;
  readonly resolveProjectName?: (projectId: string) => string;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onRemoveQuote?: (quoteId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [previewHeaderEl, setPreviewHeaderEl] = useState<HTMLDivElement | null>(null);

  // 按 6072e9be6 恢复（LP-0655）：旧位置 assets/harness/features/quotes/render.js:486-489；
  // 进入禁用态或触发清空引用时立即关闭当前容器内已打开的引用预览浮层，不误关另一容器预览。
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useEffect(() => {
    if (closePreviewSignal > 0) setOpen(false);
  }, [closePreviewSignal]);

  const effectiveOpen = !disabled && open;

  // PopoverContent 经 Base UI Portal 挂在 document.body，不在 WorkspaceApp 根观测器子树内；
  // 展开时独立挂载同一 quoteOverflowObserver，确保标题与路径超宽时同步应用 12px → 35% 右侧渐隐。
  useEffect(() => {
    if (!effectiveOpen || !previewHeaderEl) return undefined;
    return installQuoteOverflowObserver(previewHeaderEl);
  }, [effectiveOpen, previewHeaderEl]);
  const label = quoteDisplayLabel(quote);
  const isMono = Boolean(quote.sourcePath || quote.kind === "code");
  const { name: iconName, colorClass: iconTone } = resolveQuoteIconMeta(quote);
  const canLocate = Boolean(onJumpToQuoteSource && (quote.sourceMessageId || quote.sourcePath));
  const isWorkspaceFile = quote.kind === "workspaceFile";
  const isCodeBody = quote.kind === "code" || quote.kind === "file" || quote.kind === "diff";
  const lookupProjectName = (projectId: string): string => {
    const direct = resolveProjectName?.(projectId);
    if (direct) return direct;
    const rawProjects = (getSidebar() as { readonly projects?: ReadonlyArray<{ readonly id?: string; readonly name?: string }> } | null)?.projects ?? [];
    return rawProjects.find(p => p?.id === projectId)?.name ?? "";
  };
  const showSubPath = Boolean(quote.sourcePath && (quote.sourcePath !== (quote.title || label) || quote.sourceProjectId || quote.lineRange));
  const subPathText = showSubPath ? formatQuotePreviewSubPath(quote, lookupProjectName) : "";

  return (
    <PopoverRoot open={effectiveOpen} onOpenChange={nextOpen => setOpen(!disabled && nextOpen)}>
      <div
        data-role="top-quote-card"
        data-kind={quote.kind}
        data-role-source={quote.role || undefined}
        className={cn(
          "quote-pill inline-flex min-h-[28px] max-w-[min(100%,220px)] shrink-0 items-center rounded-[8px] border border-line",
          "bg-[color-mix(in_srgb,var(--text)_4%,var(--composer-bg,var(--side)))] text-[length:var(--control-font-size-sm,12px)] leading-[1.35] text-fg",
          // 用户要求（2026-12-21）：去除引用胶囊及移除按钮 hover 视觉变化，仅保留光标与展开预览态。
          "transition-[border-color,background-color] duration-120",
          "max-[760px]:min-h-[32px] max-[760px]:max-w-[min(100%,140px)] motion-reduce:transition-none",
        )}
      >
        {/* 按 6072e9be6 恢复（LP-0654 / LP-0835）：PopoverTrigger 须位于 ComposerHoverTooltip 外侧，防止打开后 disabled={effectiveOpen} 卸载重建触发器导致再点不关或 Esc 焦点丢失。 */}
        <PopoverTrigger
          disabled={disabled}
          render={
            <button
              type="button"
              disabled={disabled}
              title={quote.sourcePath || label}
              aria-expanded={effectiveOpen ? "true" : "false"}
              aria-label={`预览引用：${label}`}
              className={cn(
                "quote-pill-main elves-focus-ring inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-l-[7px] border-0 bg-transparent py-1 pr-1.5 pl-2 text-left text-inherit disabled:cursor-not-allowed disabled:opacity-60 max-[760px]:min-h-[32px]",
                effectiveOpen && "is-previewing bg-hover",
              )}
            >
              <ComposerHoverTooltip
                content={quote.sourcePath || label}
                disabled={effectiveOpen}
                className="min-w-0 max-w-full flex-[0_1_auto] items-center gap-1.5"
              >
                <Icon name={iconName} size={14} className={cn("quote-pill-icon shrink-0", iconTone)} />
                {/* 用户要求（2026-12-22）：引用标签取消 "..." 省略号，统一改为 12px → 35% 右侧透明度渐隐（溢出时生效，不淡化右侧 × 按钮）。 */}
                <span className={cn("quote-pill-label min-w-0 flex-[0_1_auto] overflow-hidden whitespace-nowrap font-medium", isMono && "is-mono font-mono")}>
                  {label}
                </span>
              </ComposerHoverTooltip>
            </button>
          }
        />

        {onRemoveQuote ? (
          <button
            type="button"
            disabled={disabled}
            aria-label={`移除引用：${label}`}
            onKeyDown={event =>
              handleQuoteRemoveKeyDown(event, {
                disabled,
                onClosePreview: () => setOpen(false),
                onRemove: () => onRemoveQuote(quote.id),
              })
            }
            onClick={event => {
              event.preventDefault();
              event.stopPropagation();
              if (!disabled) {
                setOpen(false);
                onRemoveQuote(quote.id);
              }
            }}
            className="quote-pill-rm elves-focus-ring relative inline-flex min-h-[26px] w-6 shrink-0 cursor-pointer items-center justify-center rounded-r-[7px] border-0 border-l border-[color-mix(in_srgb,var(--line)_65%,transparent)] bg-transparent p-0 text-muted disabled:cursor-not-allowed disabled:opacity-40 max-[760px]:min-h-[32px] max-[760px]:w-8"
          >
            <Icon name="close" size={12} />
          </button>
        ) : null}
      </div>

      <PopoverContent
        side="top"
        align="start"
        role="dialog"
        aria-label="引用内容预览"
        data-role="quote-preview-popover"
        className="quote-preview-popover w-[min(420px,calc(100vw-16px))] overflow-hidden rounded-[12px] border border-line bg-control p-0 text-fg shadow-[0_12px_32px_rgba(0,0,0,0.18)]"
      >
        <div
          ref={setPreviewHeaderEl}
          className="quote-preview-header flex items-center justify-between gap-2 border-b border-menu-divider bg-[color-mix(in_srgb,var(--text)_3%,var(--control-bg,var(--side)))] px-3 py-2.5"
        >
          <div className="quote-preview-title-wrap flex min-w-0 flex-1 items-center gap-1.5">
            <Icon name={iconName} size={14} className={cn("quote-preview-icon shrink-0", iconTone)} />
            <div className="flex min-w-0 flex-1 flex-col">
              {/* 用户要求（2026-12-22）：取消 "..." 省略号，改为 12px → 35% 右侧透明度渐隐。 */}
              <span className="quote-preview-title overflow-hidden whitespace-nowrap text-[length:var(--control-font-size-sm,12px)] font-semibold text-fg">
                {quote.title || label}
              </span>
              {subPathText ? (
                <span className="quote-preview-path overflow-hidden whitespace-nowrap font-mono text-[length:var(--menu-description-font-size,11px)] text-muted">
                  {subPathText}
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
          {isWorkspaceFile ? (
            <p className="quote-preview-meta m-0 text-[length:var(--control-font-size-sm,12px)] leading-[1.6] break-words text-muted select-text">
              {formatWorkspaceFileQuoteDescription(quote)}
            </p>
          ) : isCodeBody ? (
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
                variant="secondary"
                size="sm"
                compact
                aria-label="定位到原内容位置"
                leadingIcon={<Icon name="locate" size="1em" />}
                onClick={() => {
                  setOpen(false);
                  onJumpToQuoteSource?.(quote);
                }}
              >
                定位原内容
              </Button>
            ) : null}
            {onRemoveQuote ? (
              <Button
                variant="danger"
                size="sm"
                compact
                aria-label="移除此引用"
                disabled={disabled}
                onClick={() => {
                  setOpen(false);
                  onRemoveQuote(quote.id);
                }}
              >
                移除此引用
              </Button>
            ) : null}
          </div>
        ) : null}
      </PopoverContent>
    </PopoverRoot>
  );
}

// 按 6072e9be6 恢复（LP-0012）：导出 ComposerQuotesStrip 供主输入区 ComposerChipsBar 与历史行内编辑器 MessageEditInline 共享复用；
// 每个 TopQuotePill 持有独立 PopoverRoot 生命周期，组件卸载或清空引用时仅精准销毁当前容器所属的 quote-preview-popover，绝不误关另一容器预览。
export interface ComposerQuotesStripProps {
  readonly quotes: readonly TopQuoteCard[];
  readonly disabled: boolean;
  readonly compactForDock?: boolean;
  readonly className?: string;
  readonly dataRole?: string;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly resolveProjectName?: (projectId: string) => string;
  readonly onRemoveQuote?: (quoteId: string) => void;
  readonly onClearAllQuotes?: () => void;
  readonly onExpandCompactQuotes?: () => void;
}

export function ComposerQuotesStrip({
  quotes,
  disabled,
  compactForDock = false,
  className,
  dataRole = "composer-quotes-strip",
  onJumpToQuoteSource,
  resolveProjectName,
  onRemoveQuote,
  onClearAllQuotes,
  onExpandCompactQuotes,
}: ComposerQuotesStripProps) {
  const [closePreviewSeq, setClosePreviewSeq] = useState(0);

  if (quotes.length === 0) return null;

  if (compactForDock) {
    // 按 6072e9be6 恢复（LP-0655）：旧位置 assets/harness/features/quotes/render.js:513-524；
    // 审批展开紧凑态单条展示「已引用：<摘录/文件名>」，多条展示「已引用 N 处内容」，并透传 disabled。
    return (
      <div data-role={dataRole} className={cn("composer-context-bar is-compact-summary mb-0.5 flex flex-nowrap items-center overflow-hidden pb-1", className)}>
        <button
          type="button"
          data-role="quote-compact-summary-pill"
          disabled={disabled}
          onClick={() => onExpandCompactQuotes?.()}
          className="quote-compact-summary-pill elves-focus-ring inline-flex min-h-[24px] max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-line bg-[color-mix(in_srgb,var(--text)_5%,var(--composer-bg,var(--side)))] px-2 py-0.5 text-[length:var(--control-font-size-sm,12px)] text-fg hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40 max-[760px]:min-h-[32px]"
        >
          <Icon name="quote" size={12} className="quote-pill-icon shrink-0 text-muted" />
          <span className="quote-pill-label min-w-0 overflow-hidden whitespace-nowrap">{formatCompactQuotesSummaryLabel(quotes)}</span>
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
    // 按 6072e9be6 恢复（LP-0120）：旧位置 assets/harness/features/composer/composer-dom.js:173-177 & style.css .composer-context-bar；
    // 单行横滚（flex-nowrap overflow-x-auto）、纯 8px 下留白（mb-2）且无内部分隔线（border-b-0）。
    <div
      data-role={dataRole}
      className={cn(
        "composer-context-bar mb-2 flex min-w-0 max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto overflow-y-hidden overscroll-x-contain border-b-0",
        className,
      )}
    >
      {quotes.map(quote => (
        <TopQuotePill
          key={quote.id}
          quote={quote}
          disabled={disabled}
          closePreviewSignal={closePreviewSeq}
          resolveProjectName={resolveProjectName}
          onJumpToQuoteSource={onJumpToQuoteSource}
          onRemoveQuote={onRemoveQuote}
        />
      ))}

      {quotes.length >= 2 && (onClearAllQuotes || onRemoveQuote) ? (
        <button
          type="button"
          data-role="quote-clear-all"
          disabled={disabled}
          aria-label="清空全部引用内容"
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            if (!disabled) {
              setClosePreviewSeq(seq => seq + 1);
              handleClearAll();
            }
          }}
          className="quote-clear-all elves-focus-ring min-h-[28px] shrink-0 cursor-pointer rounded-[6px] border-0 bg-transparent px-2 py-1 text-[length:var(--control-font-size-sm,12px)] whitespace-nowrap text-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 max-[760px]:min-h-[32px]"
        >
          清空引用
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
          <span className={cn("inline-quote-label min-w-0 overflow-hidden whitespace-nowrap", quote.kind === "code" && "font-mono")}>{quote.text}</span>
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
 *   点击打开预览浮层，>=2 条时显示「清空引用」，审批紧凑态折叠为单枚汇总胶囊；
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
  compactMode = false,
  disabled,
  hasProseMirror = false,
  compactForDock = false,
  onRemoveFileMention,
  onRemoveSkill,
  onRemoveInlineQuote,
  onRemoveQuote,
  onClearAllQuotes,
  onJumpToQuoteSource,
  resolveProjectName,
  onExpandCompactQuotes,
  onClearGoalMode,
  onClearScheduledAt,
  onClearCompactMode,
}: ComposerChipsBarProps) {
  const hasScheduled = scheduledAtMs !== null && scheduledAtMs > 0;
  const showFallbackInlineChips = !hasProseMirror && (goalMode || hasScheduled || fileMentions.length > 0 || skills.length > 0 || inlineQuotes.length > 0);

  if (quotes.length === 0 && !showFallbackInlineChips) return null;

  return (
    <div data-role="composer-chip-strip" className="flex min-w-0 flex-col">
      <ComposerQuotesStrip
        quotes={quotes}
        disabled={disabled}
        compactForDock={compactForDock}
        onJumpToQuoteSource={onJumpToQuoteSource}
        resolveProjectName={resolveProjectName}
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

          {hasScheduled && compactMode ? (
            <span
              data-role="composer-compact-chip"
              className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-accent-solid/35 bg-accent-solid/12 px-2 text-[length:var(--menu-description-font-size,11px)] font-medium text-accent-text select-none"
            >
              <Icon name="compactContext" size={12} />
              <span>压缩</span>
              {onClearCompactMode ? (
                <button
                  type="button"
                  disabled={disabled}
                  aria-label="取消定时压缩"
                  onClick={onClearCompactMode}
                  className="elves-focus-ring ml-0.5 inline-grid h-4 w-4 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-current hover:bg-hover"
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
              <ComposerHoverTooltip key={`${item.projectId ?? ""}:${item.path}`} content={title} className="max-w-[200px] max-[760px]:max-w-[140px]">
                <span
                  title={title}
                  data-file-mention-path={item.path}
                  data-file-mention-unresolved={item.unresolved ? "true" : undefined}
                  className={cn(
                    "inline-flex h-6 max-w-full items-center gap-1 rounded-[6px] border border-line bg-side px-2 text-[length:var(--menu-description-font-size,11px)] text-fg select-none",
                    item.unresolved && "opacity-55",
                  )}
                >
                  <Icon name={item.isDir ? "folderClosed" : "file"} size={12} className="text-info" />
                  <span className="inline-file-name min-w-0 overflow-hidden whitespace-nowrap">{item.isDir ? `${baseName}/` : baseName}</span>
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
              </ComposerHoverTooltip>
            );
          })}

          {skills.map(skill => {
            const label = skill.displayName || skill.name;
            const unresolved = skill.unresolved || !skill.path;
            const skillTitle = unresolved ? `${label}（当前项目或实例不可用，发送时自动忽略）` : label;
            return (
              <ComposerHoverTooltip key={`${skill.name}:${skill.path}`} content={skillTitle} className="max-w-[200px]">
                <span
                  title={skillTitle}
                  data-skill-name={skill.name}
                  data-skill-unresolved={unresolved ? "true" : undefined}
                  className={cn(
                    "inline-flex h-6 max-w-full items-center gap-1 rounded-[6px] border border-line bg-side px-2 text-[length:var(--menu-description-font-size,11px)] text-fg select-none",
                    unresolved && "opacity-50",
                  )}
                >
                  <Icon name="sparkles" size={12} className="text-accent-text" />
                  <span className="inline-skill-name min-w-0 overflow-hidden whitespace-nowrap">{label}</span>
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
              </ComposerHoverTooltip>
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
