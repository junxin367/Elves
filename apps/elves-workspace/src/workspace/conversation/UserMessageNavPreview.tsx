import { Icon, cn } from "@elves/ui";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { TranscriptItem, UserMessageNavEntry } from "./conversationModel";

export interface NavArtifactChip {
  readonly label: string;
  readonly kind?: "file" | "tool" | "error" | "media";
}

export interface NavMediaThumb {
  readonly id?: string;
  readonly kind: "image" | "video";
  readonly url: string;
  readonly alt?: string;
}

export type NavPreviewContentState = "ready" | "loading" | "unavailable";

export interface NavRemoteEntry {
  readonly id: string;
  readonly ordinal: number;
  readonly messageId?: string | null;
  readonly turnId?: string | null;
  readonly turnSeq?: number | null;
  readonly userPreview: string;
  readonly isFallbackPreview?: boolean;
  readonly previewState?: NavPreviewContentState;
  readonly replyPreview?: string;
  readonly loaded?: boolean;
  readonly mediaThumbs?: readonly NavMediaThumb[];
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
  readonly previewState?: NavPreviewContentState;
  readonly mediaThumbs?: readonly NavMediaThumb[];
  readonly artifacts: readonly NavArtifactChip[];
  readonly bookmarkKey: string | null;
}

const MAX_ANCESTOR_WALK_DEPTH = 48;
const FALLBACK_NAV_PREVIEW_TEXTS = new Set(["[图片附件]", "[视频附件]", "[文件附件]", "[引用内容]", "（空消息）", "（历史消息）"]);

export function isFallbackNavPreviewText(text: string): boolean {
  return FALLBACK_NAV_PREVIEW_TEXTS.has(text.trim());
}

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

/**
 * 用户要求（OPT-035）：直接从前端已加载 TranscriptItem.media 提取可展示 20×20 缩略图，不改后端 /api/read/turnIndex 协议；
 * 跳过 unavailable 媒体与缺少 posterUrl 的视频，无可用图时由预览卡回退中性占位文字，禁止渲染破损 <img>。
 */
export function deriveItemMediaThumbs(item: TranscriptItem | undefined): NavMediaThumb[] {
  if (!item?.media || item.media.length === 0) return [];
  const thumbs: NavMediaThumb[] = [];
  for (const asset of item.media) {
    if (!asset || asset.unavailable) continue;
    if (asset.kind === "image") {
      const url = typeof asset.url === "string" ? asset.url.trim() : "";
      if (url) thumbs.push({ id: asset.id, kind: "image", url, alt: asset.alt || "图片预览" });
    } else if (asset.kind === "video") {
      const posterUrl = typeof asset.posterUrl === "string" ? asset.posterUrl.trim() : "";
      if (posterUrl) thumbs.push({ id: asset.id, kind: "video", url: posterUrl, alt: asset.alt || "视频预览" });
    }
  }
  return thumbs;
}

/**
 * 提取用户消息的文件芯片：覆盖编辑文件、文件提及与上传文件/文件夹附件（含 pasted-text-N.txt）；
 * 跳过图片/视频附件，且不再生成「N 个媒体」芯片（OPT-035），避免与 20×20 缩略图或未加载占位文字重复。
 * 按规范化路径与标签去重，保留异目录同名文件。
 */
export function deriveItemArtifacts(item: TranscriptItem | undefined): NavArtifactChip[] {
  if (!item) return [];
  const chips: NavArtifactChip[] = [];
  const seen = new Set<string>();
  const pushFileChip = (pathOrKey: string, label: string) => {
    const cleanLabel = label.trim();
    if (!cleanLabel) return;
    const key = `${pathOrKey.trim().replaceAll("\\", "/")}\u0000${cleanLabel}`;
    if (seen.has(key)) return;
    seen.add(key);
    chips.push({ label: cleanLabel, kind: "file" });
  };
  if (item.editedFiles && item.editedFiles.length > 0) {
    for (const file of item.editedFiles) {
      const label = file.displayPath || file.path.split(/[\\/]/).at(-1) || file.path;
      pushFileChip(file.path || label, label);
    }
  }
  if (item.fileMentions && item.fileMentions.length > 0) {
    for (const mention of item.fileMentions) {
      const label = mention.path.split(/[\\/]/).at(-1) || mention.path;
      pushFileChip(mention.path || label, label);
    }
  }
  if (item.attachments && item.attachments.length > 0) {
    for (const att of item.attachments) {
      if (att.kind !== "file" && att.kind !== "folder") continue;
      const rawPath = att.path ?? "";
      const fallbackName = rawPath ? rawPath.split(/[\\/]/).at(-1) || rawPath : "文件";
      const label = att.name?.trim() || fallbackName;
      pushFileChip(rawPath || label, label);
    }
  }
  return chips;
}

export interface NavPreviewAttachmentsView {
  readonly visibleThumbs: readonly NavMediaThumb[];
  readonly visibleChips: readonly NavArtifactChip[];
  readonly overflowCount: number;
  readonly chipMaxWidthClass: "max-w-[156px]" | "max-w-[106px]";
}

/**
 * 用户要求（OPT-035）：20×20 缩略图与 20px 文件芯片在同一条 flex-nowrap 单行附件栏合并展示，配额固定为：
 * - 纯媒体：最多 3 张缩略图 + 溢出 +N；
 * - 纯文件：最多 2 个文件芯片（单芯片 max-w-[156px]，双芯片单个 max-w-[106px]）+ 溢出 +N；
 * - 媒体与文件混排：最多 2 张缩略图 + 1 个文件芯片（max-w-[156px]）+ 合并剩余总数（剩余缩略图 + 剩余文件）的 +N。
 * 须与归档效果稿 docs/待跟进/attachments/OPT-035/user-message-nav-preview-states.html 保持一致。
 */
export function resolveNavPreviewAttachments(
  mediaThumbs: readonly NavMediaThumb[] | undefined,
  artifacts: readonly NavArtifactChip[] | undefined,
): NavPreviewAttachmentsView {
  const thumbs = (mediaThumbs ?? []).filter(item => Boolean(item && item.url));
  const chips = (artifacts ?? []).filter(chip => Boolean(chip && chip.label) && (thumbs.length === 0 || chip.kind !== "media"));
  const hasMixed = thumbs.length > 0 && chips.length > 0;
  const maxThumbs = hasMixed ? 2 : 3;
  const maxChips = hasMixed ? 1 : 2;
  const visibleThumbs = thumbs.slice(0, maxThumbs);
  const visibleChips = chips.slice(0, maxChips);
  const overflowCount = thumbs.length - visibleThumbs.length + (chips.length - visibleChips.length);
  const chipMaxWidthClass = !hasMixed && visibleChips.length > 1 ? "max-w-[106px]" : "max-w-[156px]";
  return { visibleThumbs, visibleChips, overflowCount, chipMaxWidthClass };
}

export interface PreviewBubbleProps {
  readonly entry: ResolvedNavEntry;
  readonly bookmarked: boolean;
  readonly canBookmark?: boolean;
  readonly topOffsetPx: number;
  readonly loading: boolean;
  readonly bookmarkBtnRef: React.RefObject<HTMLButtonElement | null>;
  readonly onToggleBookmark: (bookmarkKey: string) => void;
  readonly onJump: (entry: ResolvedNavEntry) => void;
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  readonly onMouseEnter: () => void;
  readonly onMouseLeave: () => void;
}

// 按 6072e9be6 恢复（LP-0586）：旧位置 assets/harness/features/conversation/user-message-nav.js:1075-1082
export function resolveNavPreviewBookmarkCopy(canBookmark: boolean, bookmarked: boolean): string {
  if (!canBookmark) return "该消息尚无稳定标识，暂不支持书签";
  return bookmarked ? "取消书签" : "加入书签";
}

function NavPreviewAttachmentsRow({ attachments, hasTextAbove }: { readonly attachments: NavPreviewAttachmentsView; readonly hasTextAbove: boolean }) {
  if (attachments.visibleThumbs.length === 0 && attachments.visibleChips.length === 0) return null;
  return (
    <div data-role="user-msg-nav-artifacts" className={cn("flex min-w-0 flex-nowrap items-center gap-1", hasTextAbove ? "mt-1.5" : "mt-[2px]")}>
      {attachments.visibleThumbs.map((thumb, idx) => (
        <span
          key={`${thumb.id ?? thumb.url}:${idx}`}
          data-role="user-msg-nav-thumb"
          title={thumb.alt || ""}
          className="relative h-[20px] w-[20px] shrink-0 overflow-hidden rounded-[4px] border border-line bg-side"
        >
          <img src={thumb.url} alt={thumb.alt || "图片预览"} className="block h-full w-full object-cover" />
          {thumb.kind === "video" ? (
            <span
              data-role="user-msg-nav-video-badge"
              aria-hidden="true"
              className="absolute right-[1px] bottom-[1px] inline-grid h-[10px] w-[10px] place-items-center rounded-full bg-black/72 text-white"
            >
              <svg width="6" height="6" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                <path d="M3 2.2v7.6L10 6 3 2.2z" />
              </svg>
            </span>
          ) : null}
        </span>
      ))}
      {attachments.visibleChips.map((chip, idx) => (
        <span
          key={`${chip.label}:${idx}`}
          title={chip.label}
          className={cn(
            "user-msg-nav-artifact-chip inline-flex h-[20px] min-w-0 flex-[0_1_auto] items-center truncate rounded-[4px] border border-line bg-side px-1.5 text-[10px] leading-[18px] text-fg-secondary",
            attachments.chipMaxWidthClass,
          )}
        >
          {chip.label}
        </span>
      ))}
      {attachments.overflowCount > 0 ? (
        <span
          data-role="user-msg-nav-artifacts-overflow"
          className="inline-grid h-[20px] min-w-[20px] shrink-0 place-items-center rounded-[4px] border border-line bg-side px-1 text-[10px] font-medium tabular-nums text-fg-secondary"
        >
          +{attachments.overflowCount}
        </span>
      ) : null}
    </div>
  );
}

export function NavPreviewBubble({
  entry,
  bookmarked,
  canBookmark,
  topOffsetPx,
  loading,
  bookmarkBtnRef,
  onToggleBookmark,
  onJump,
  onKeyDown,
  onMouseEnter,
  onMouseLeave,
}: PreviewBubbleProps) {
  const effectiveCanBookmark = canBookmark !== undefined ? canBookmark : Boolean(entry.bookmarkKey);
  const bookmarkTitle = resolveNavPreviewBookmarkCopy(effectiveCanBookmark, bookmarked);
  const previewState: NavPreviewContentState = entry.previewState ?? "ready";
  const attachments = resolveNavPreviewAttachments(entry.mediaThumbs, entry.artifacts);
  const trimmedText = typeof entry.userPreview === "string" ? entry.userPreview.trim() : "";
  const isFallbackText = entry.isFallbackPreview === true || isFallbackNavPreviewText(trimmedText);
  // 用户要求（OPT-035）：有可用缩略图且用户无正文输入时，隐藏占位文字，仅展示 20×20 缩略图；
  // 纯文件/文件提及无正文时同样隐藏 [文件附件]/（空消息）仅展示文件芯片，且不误隐藏无缩略图的 [图片附件] 或 [引用内容]。
  const hideFallbackForThumbs = attachments.visibleThumbs.length > 0 && isFallbackText;
  const hideFallbackForChips = isFallbackText && attachments.visibleChips.length > 0 && (trimmedText === "[文件附件]" || trimmedText === "（空消息）");
  const showBodyText = previewState === "unavailable" || (Boolean(trimmedText) && !hideFallbackForThumbs && !hideFallbackForChips);
  const displayText = previewState === "unavailable" ? "预览暂不可用" : trimmedText;
  const useSubtleText = previewState === "unavailable" || isFallbackText;

  return (
    <div
      data-role="user-msg-nav-preview"
      data-entry-id={entry.id}
      data-preview-state={previewState}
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
      {/* 用户要求（OPT-035）：保留顶部 #N 跳转定位与 24×24px 书签按钮，无论是否已加载均统一文案为「跳转定位」；去除底部 AI 回复与红字重试区。 */}
      <div className="mb-[5px] flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={event => {
            event.stopPropagation();
            onJump(entry);
          }}
          className="elves-focus-ring inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-[4px] border-0 bg-transparent p-0 text-left font-medium text-fg hover:text-accent-text"
        >
          <span className="shrink-0 tabular-nums text-muted">#{entry.ordinal}</span>
          <span className="truncate">跳转定位</span>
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
            "elves-focus-ring inline-grid h-[24px] w-[24px] shrink-0 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40",
            bookmarked ? "is-bookmarked text-accent-text" : "text-muted hover:text-fg",
          )}
        >
          {/* 对齐 6072e9be6 features.css:2133：消息导航预览卡书签图标固定 14px。 */}
          <Icon name="pin" size={14} />
        </button>
      </div>

      {previewState === "loading" ? (
        <div
          data-role="user-msg-nav-skeleton"
          role="status"
          aria-label="正在加载预览"
          className="flex animate-pulse flex-col gap-1.5 py-[3px] pb-[2px] motion-reduce:animate-none"
        >
          <div data-role="user-msg-nav-skeleton-bar" className="h-[10px] w-full rounded-[4px] bg-fg/10" />
          <div data-role="user-msg-nav-skeleton-bar" className="h-[10px] w-[82%] rounded-[4px] bg-fg/10" />
        </div>
      ) : (
        <>
          {showBodyText ? (
            <p
              data-role="user-msg-nav-preview-text"
              className={cn(
                "m-0 line-clamp-3 break-words text-[length:var(--control-font-size-sm,12px)] leading-[1.45]",
                useSubtleText ? "text-muted" : "text-fg",
              )}
            >
              {displayText}
            </p>
          ) : null}

          {previewState === "ready" ? <NavPreviewAttachmentsRow attachments={attachments} hasTextAbove={showBodyText} /> : null}

          {loading ? (
            <div data-role="user-msg-nav-loading" className="mt-[7px] inline-flex items-center gap-1.5 text-[11px] text-muted">
              <span
                aria-hidden="true"
                className="h-[11px] w-[11px] shrink-0 animate-spin rounded-full border-[1.5px] border-muted/30 border-t-muted motion-reduce:animate-none"
              />
              <span>正在加载该轮历史…</span>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
