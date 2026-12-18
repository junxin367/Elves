import { Icon, cn } from "@elves/ui";
import type { TopQuoteCard } from "./conversationModel";
import { resolveQuoteIconMeta, resolveStaticQuoteDisplayText } from "./UserMessageLayers";

/**
 * 用户消息第 3 层：静态引用胶囊条（.message-quotes-bar，对齐 quotes/render.js:2,23 & conversation.css:1674）：
 * - 严格静态、无任何展开交互；独立位于 .user-bubble 正上方，兼顾空正文仅引用不产生空气泡，编辑态隐藏由编辑框接管；
 * - 8px 圆角、28px 高度、4px 8px 内边距、14px 语义色图标 + 去除来源/角色描述的单行内容；
 * - 桌面端最大宽 200px（与上方文件胶囊对齐），手机 <=760px 收紧至 140px；
 * - 用户要求（2026-12-18 15:30）：已发送气泡引用标签取消 "..." 省略号，统一复用 .message-quote-label 20px 右侧透明度渐隐（短文案保持 100% 实色）。
 */
export function StaticUserQuotesBar({
  quotes,
  onJumpToQuoteSource,
}: {
  readonly quotes: readonly TopQuoteCard[];
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
}) {
  if (quotes.length === 0) return null;
  const isSingle = quotes.length === 1;
  return (
    <div
      data-role="message-quotes-strip"
      data-quote-count={quotes.length}
      className={cn(
        "message-quotes-bar flex max-w-full items-center gap-1.5",
        isSingle ? "is-single max-w-[200px] max-[760px]:max-w-[140px]" : "is-multi flex-wrap justify-end max-w-[520px]",
      )}
    >
      {quotes.map(quote => {
        const iconMeta = resolveQuoteIconMeta(quote);
        const displayLabel = resolveStaticQuoteDisplayText(quote);
        const canJump = Boolean(onJumpToQuoteSource);
        const pillClass = cn(
          "message-quote-pill message-quote-chip elves-focus-ring inline-flex min-h-[28px] max-w-[min(100%,200px)] max-[760px]:max-w-[140px] items-center gap-1.5 rounded-[8px] border border-line bg-[color-mix(in_srgb,var(--text)_4%,var(--composer-bg,var(--side)))] px-2 py-1 text-left text-[length:var(--control-font-size-sm,12px)] leading-[1.35] text-fg select-none [-webkit-user-select:none]",
          canJump &&
            "cursor-pointer hover:border-[color-mix(in_srgb,var(--text)_24%,var(--line))] hover:bg-[color-mix(in_srgb,var(--text)_7%,var(--composer-bg,var(--side)))]",
        );
        const inner = (
          <>
            <Icon name={iconMeta.name} size={14} className={cn("message-quote-icon shrink-0", iconMeta.colorClass)} />
            <span className={cn("message-quote-label min-w-0 overflow-hidden whitespace-nowrap font-medium text-fg", quote.sourcePath && "is-mono font-mono")}>
              {displayLabel}
            </span>
          </>
        );
        if (canJump) {
          return (
            <button
              key={quote.id}
              type="button"
              data-role="static-quote-pill"
              data-quote-kind={quote.kind}
              aria-label={`定位引用：${displayLabel}`}
              onClick={() => onJumpToQuoteSource?.(quote)}
              className={pillClass}
            >
              {inner}
            </button>
          );
        }
        return (
          <span key={quote.id} data-role="static-quote-pill" data-quote-kind={quote.kind} className={pillClass}>
            {inner}
          </span>
        );
      })}
    </div>
  );
}
