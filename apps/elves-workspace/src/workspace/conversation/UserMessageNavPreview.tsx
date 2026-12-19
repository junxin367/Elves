import { Button, Icon, cn } from "@elves/ui";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { TranscriptItem, UserMessageNavEntry } from "./conversationModel";

export interface NavArtifactChip {
  readonly label: string;
  readonly kind?: "file" | "tool" | "error" | "media";
}

export interface NavRemoteEntry {
  readonly id: string;
  readonly ordinal: number;
  readonly messageId?: string | null;
  readonly turnId?: string | null;
  readonly turnSeq?: number | null;
  readonly userPreview: string;
  readonly replyPreview?: string;
  readonly loaded?: boolean;
  readonly artifacts?: readonly NavArtifactChip[];
  readonly bookmarkKey?: string | null;
}

export interface NavRemoteJumpResult {
  readonly ok: boolean;
  readonly found?: boolean;
  readonly turnId?: string | null;
  readonly messageId?: string | null;
  readonly node?: unknown;
  readonly reason?: string;
  readonly message?: string;
  readonly code?: number;
  readonly errorCode?: string;
  readonly error?: unknown;
}

export interface ResolvedNavEntry extends UserMessageNavEntry {
  readonly loaded: boolean;
  readonly turnSeq?: number | null;
  readonly artifacts: readonly NavArtifactChip[];
  readonly bookmarkKey: string | null;
}

const MAX_ANCESTOR_WALK_DEPTH = 48;

export function isNavShortcutBlockedTarget(target: EventTarget | null, hostEl: HTMLElement | null): boolean {
  if (typeof Element !== "function") return false;
  const checkNode = (start: Element | null): boolean => {
    let current: Element | null = start;
    const visited = new Set<Element>();
    let depth = 0;
    while (current && depth < MAX_ANCESTOR_WALK_DEPTH) {
      if (visited.has(current)) break;
      visited.add(current);
      depth += 1;
      const tag = current.tagName?.toUpperCase?.() ?? "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
      if (current.getAttribute?.("contenteditable") !== null && current.getAttribute?.("contenteditable") !== "false") return true;
      if (current.classList?.contains("ProseMirror") || current.classList?.contains("workspace-reader")) return true;
      if (current.getAttribute?.("role") === "dialog" || current.getAttribute?.("aria-modal") === "true") return true;
      current = current.parentElement;
    }
    return false;
  };

  if (target instanceof Element && checkNode(target)) return true;
  if (typeof document !== "undefined") {
    if (document.activeElement instanceof Element && checkNode(document.activeElement)) return true;
    if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return true;
  }
  if (hostEl) {
    let cur: HTMLElement | null = hostEl;
    const visited = new Set<HTMLElement>();
    let depth = 0;
    while (cur && depth < MAX_ANCESTOR_WALK_DEPTH) {
      if (visited.has(cur)) break;
      visited.add(cur);
      depth += 1;
      if (cur.hidden || cur.hasAttribute("inert") || (typeof getComputedStyle === "function" && getComputedStyle(cur).display === "none")) {
        return true;
      }
      cur = cur.parentElement;
    }
  }
  return false;
}

export function resolveNavScrollBehavior(distancePx: number, viewportHeightPx: number, reducedMotion: boolean): ScrollBehavior {
  if (reducedMotion) return "auto";
  if (!Number.isFinite(distancePx) || !Number.isFinite(viewportHeightPx) || viewportHeightPx <= 0) return "auto";
  return Math.abs(distancePx) <= viewportHeightPx ? "smooth" : "auto";
}

export function deriveItemArtifacts(item: TranscriptItem | undefined): NavArtifactChip[] {
  if (!item) return [];
  const chips: NavArtifactChip[] = [];
  if (item.editedFiles && item.editedFiles.length > 0) {
    for (const file of item.editedFiles) {
      chips.push({ label: file.displayPath || file.path.split("/").at(-1) || file.path, kind: "file" });
    }
  }
  if (item.media && item.media.length > 0) {
    chips.push({ label: `${item.media.length} 个媒体`, kind: "media" });
  }
  if (item.fileMentions && item.fileMentions.length > 0) {
    for (const mention of item.fileMentions) {
      chips.push({ label: mention.path.split("/").at(-1) || mention.path, kind: "file" });
    }
  }
  return chips;
}

export interface PreviewBubbleProps {
  readonly entry: ResolvedNavEntry;
  readonly bookmarked: boolean;
  readonly canBookmark?: boolean;
  readonly topOffsetPx: number;
  readonly loading: boolean;
  readonly errorText: string;
  readonly bookmarkBtnRef: React.RefObject<HTMLButtonElement | null>;
  readonly onToggleBookmark: (bookmarkKey: string) => void;
  readonly onJump: (entry: ResolvedNavEntry) => void;
  readonly onRetryRemote: (entry: ResolvedNavEntry) => void;
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  readonly onMouseEnter: () => void;
  readonly onMouseLeave: () => void;
}

// 按 6072e9be6 恢复（LP-0586）：旧位置 assets/harness/features/conversation/user-message-nav.js:1075-1082
export function resolveNavPreviewBookmarkCopy(canBookmark: boolean, bookmarked: boolean): string {
  if (!canBookmark) return "该消息尚无稳定标识，暂不支持书签";
  return bookmarked ? "取消书签" : "加入书签";
}

export interface NavPreviewReplyView {
  readonly stateClass: "is-loading" | "is-error" | "is-remote" | "is-ready" | "is-empty";
  readonly text: string;
}

// 按 6072e9be6 恢复（LP-0586）：旧位置 assets/harness/features/conversation/user-message-nav.js:1084-1105
export function resolveNavPreviewReplyView({
  loading,
  errorText,
  loaded,
  replyPreview,
}: {
  readonly loading: boolean;
  readonly errorText: string;
  readonly loaded: boolean;
  readonly replyPreview: string;
}): NavPreviewReplyView {
  if (loading) return { stateClass: "is-loading", text: "正在加载该轮历史…" };
  if (errorText) return { stateClass: "is-error", text: errorText };
  if (!loaded) return { stateClass: "is-remote", text: "点击加载并定位该轮历史" };
  if (replyPreview) return { stateClass: "is-ready", text: replyPreview };
  return { stateClass: "is-empty", text: "暂无回复" };
}

export function NavPreviewBubble({
  entry,
  bookmarked,
  canBookmark,
  topOffsetPx,
  loading,
  errorText,
  bookmarkBtnRef,
  onToggleBookmark,
  onJump,
  onRetryRemote,
  onKeyDown,
  onMouseEnter,
  onMouseLeave,
}: PreviewBubbleProps) {
  const visibleArtifacts = entry.artifacts.slice(0, 2);
  const overflowArtifacts = Math.max(0, entry.artifacts.length - visibleArtifacts.length);
  const effectiveCanBookmark = canBookmark !== undefined ? canBookmark : Boolean(entry.bookmarkKey);
  const bookmarkTitle = resolveNavPreviewBookmarkCopy(effectiveCanBookmark, bookmarked);
  const replyView = resolveNavPreviewReplyView({
    loading,
    errorText,
    loaded: entry.loaded,
    replyPreview: entry.replyPreview,
  });
  const replyStateClass = replyView.stateClass;

  return (
    <div
      data-role="user-msg-nav-preview"
      data-entry-id={entry.id}
      data-reply-state={replyStateClass}
      role="region"
      aria-label="用户消息预览"
      onKeyDown={onKeyDown}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      style={{ top: `${Math.max(8, topOffsetPx)}px` }}
      className={cn(
        "user-msg-nav-preview pointer-events-auto absolute left-8 z-30 w-[264px] -translate-y-1/2 rounded-[10px] border border-line bg-surface p-2.5 shadow-lg",
        "text-[length:var(--control-font-size-sm,12px)] text-fg",
      )}
    >
      <div className="mb-1 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={event => {
            event.stopPropagation();
            onJump(entry);
          }}
          className="elves-focus-ring inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-[4px] border-0 bg-transparent p-0 text-left font-medium text-fg hover:text-accent-text"
        >
          <span className="shrink-0 tabular-nums text-muted">#{entry.ordinal}</span>
          <span className="truncate">{entry.loaded ? "跳转定位" : "点击加载并定位"}</span>
        </button>
        <button
          ref={bookmarkBtnRef}
          type="button"
          data-role="user-msg-nav-bookmark-toggle"
          disabled={!effectiveCanBookmark}
          aria-disabled={effectiveCanBookmark ? "false" : "true"}
          aria-pressed={bookmarked ? "true" : "false"}
          aria-label={bookmarkTitle}
          title={bookmarkTitle}
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            if (effectiveCanBookmark && entry.bookmarkKey) onToggleBookmark(entry.bookmarkKey);
          }}
          className={cn(
            "elves-focus-ring inline-grid h-6 w-6 shrink-0 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40",
            bookmarked ? "is-bookmarked text-accent-text" : "text-muted hover:text-fg",
          )}
        >
          {/* 对齐 6072e9be6 features.css:2133：消息导航预览卡书签图标固定 14px。 */}
          <Icon name="pin" size={14} />
        </button>
      </div>

      <p className="m-0 line-clamp-3 break-words text-[length:var(--control-font-size-sm,12px)] leading-[1.45] text-fg">{entry.userPreview}</p>

      {visibleArtifacts.length > 0 ? (
        <div data-role="user-msg-nav-artifacts" className="mt-1.5 flex flex-wrap items-center gap-1">
          {visibleArtifacts.map((chip, idx) => (
            <span
              key={`${chip.label}:${idx}`}
              className="user-msg-nav-artifact-chip inline-flex max-w-[110px] truncate rounded-[4px] border border-line bg-side px-1.5 py-0.5 text-[0.71429rem] text-fg-secondary"
            >
              {chip.label}
            </span>
          ))}
          {overflowArtifacts > 0 ? (
            <span data-role="user-msg-nav-artifacts-overflow" className="text-[0.71429rem] tabular-nums text-muted">
              +{overflowArtifacts}
            </span>
          ) : null}
        </div>
      ) : null}

      <div
        data-role="user-msg-nav-reply"
        className={cn(
          "mt-1.5 border-t border-line/70 pt-1.5 text-[length:var(--menu-description-font-size,11px)] leading-[1.4]",
          replyStateClass,
          errorText ? "text-danger-text" : "text-muted",
        )}
      >
        {replyView.stateClass === "is-error" ? (
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 flex-1 break-words">{replyView.text}</span>
            {/* 按 6072e9be6 恢复（LP-0587）：旧位置 assets/harness/features/conversation/user-message-nav.js:2233 */}
            <Button
              variant="text"
              size="sm"
              compact
              data-role="user-msg-nav-retry-jump"
              aria-label="重试加载目标消息"
              onClick={event => {
                event.stopPropagation();
                onRetryRemote(entry);
              }}
            >
              重试
            </Button>
          </div>
        ) : replyView.stateClass === "is-ready" ? (
          <p className="m-0 line-clamp-2 break-words">{replyView.text}</p>
        ) : (
          <span>{replyView.text}</span>
        )}
      </div>
    </div>
  );
}
