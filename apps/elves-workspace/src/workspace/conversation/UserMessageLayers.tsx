import {
  COMPACT_CONTEXT_MENU_MIN_WIDTH,
  type ContextMenuItem,
  type ContextMenuPoint,
  FileIcon,
  Icon,
  PopoverMenu,
  type PopoverMenuItem,
  cn,
  copyRichContent,
  copyText,
  platformContextShortcuts,
  selectionContainsPoint,
  serializeRichSkillSelection,
  showToast,
} from "@elves/ui";
import { type MouseEvent, useMemo, useState } from "react";
import * as quotesModelModule from "../../../../../assets/harness/features/quotes/model.js";
import { formatMessageTimestamp } from "../../../../../assets/harness/format.js";
import type { RemoteVideoAssetLike } from "../../engines/markdown";
import { extractSelectionQuoteCandidate, isMentionOwnedByInlineFileMentions } from "./composerFileMentions";
import type { TopQuoteCard, TranscriptItem } from "./conversationModel";
import type { MessageQuoteSelectionPayload, VideoPreviewTarget } from "./conversationPaneTypes";
import type { TranscriptEventPayload } from "./TranscriptEventLine";

interface QuotesModelRuntimeExt {
  readonly isMentionOwnedByWorkspaceQuotes?: (mentionPath: string, quotedRefs: readonly unknown[], threadCwd?: string) => boolean;
  readonly quotePreviewText?: (quote: unknown) => string;
  readonly quoteShortLabel?: (quote: unknown) => string;
}

const quotesModelRuntime = quotesModelModule as unknown as QuotesModelRuntimeExt;

export interface ExtendedTranscriptItem extends TranscriptItem {
  readonly pendingSteering?: boolean;
  readonly eventPayload?: TranscriptEventPayload;
  readonly questionReplies?: ReadonlyArray<{ readonly question: string; readonly answer: string }>;
}

export const NON_MESSAGE_MENU_TARGET_SELECTOR =
  'img, .message-image, .message-image-link, .mermaid-diagram-trigger, .message-video-preview, video, .local-file-reference, .local-file-link, [data-local-file-path], a.message-file-mention, [role="menu"]';

export function resolveContextMenuAnchorPoint(
  clientX: number,
  clientY: number,
  target: EventTarget | null,
  fallbackContainer: HTMLElement | null,
): ContextMenuPoint {
  if (clientX !== 0 || clientY !== 0) return { x: clientX, y: clientY };
  const rect = (target instanceof Element ? target : fallbackContainer)?.getBoundingClientRect();
  return rect ? { x: Math.round(rect.left + 8), y: Math.round(rect.bottom + 4) } : { x: 16, y: 16 };
}

/**
 * 构建正文非空选区右键菜单（对齐 S6 正文右键 & 6072e9be6:ui/text-context-menu.js）：
 * 仅展示「引用到输入框」+「复制（Ctrl+C / ⌘C）」，不被外层消息级菜单覆写。
 */
export function buildBodySelectionMenuItems({
  container,
  selection,
  selectedText,
  item,
  threadId,
  canQuote,
  onQuoteMessage,
}: {
  readonly container: HTMLElement | null;
  readonly selection: Selection | null;
  readonly selectedText: string;
  readonly item: TranscriptItem;
  readonly threadId: string | null;
  readonly canQuote: boolean;
  readonly onQuoteMessage?: (payload: MessageQuoteSelectionPayload) => void;
}): readonly ContextMenuItem[] {
  const shortcuts = platformContextShortcuts();
  const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
  const richSkillCopy = range ? serializeRichSkillSelection(range) : null;
  const extractedCandidate = container ? extractSelectionQuoteCandidate(container) : null;
  const entries: ContextMenuItem[] = [];

  if (canQuote && onQuoteMessage) {
    entries.push({
      id: "quote-to-composer",
      label: "引用到输入框",
      icon: <Icon name="quote" size="1em" />,
      onSelect: () => {
        const q = extractedCandidate?.quote;
        onQuoteMessage({
          message: item,
          selectedText: q?.text || selectedText,
          kind: q?.kind ?? "message",
          role: q?.role ?? item.role,
          sourcePath: q?.sourcePath,
          sourceProjectId: q?.sourceProjectId,
          sourceThreadId: q?.sourceThreadId ?? threadId ?? undefined,
          lineStart: q?.lineStart,
          lineEnd: q?.lineEnd,
          language: q?.language,
          inMobileFullScreen: extractedCandidate?.inMobileFullScreen,
        });
      },
    });
  }

  entries.push({
    id: "copy-selection",
    label: "复制",
    icon: <Icon name="copy" size="1em" />,
    shortcut: shortcuts.copy,
    ariaKeyShortcuts: shortcuts.copyAria,
    onSelect: () => {
      const notify = (message: string, isError?: boolean) => showToast(message, { variant: isError ? "danger" : "default" });
      void (richSkillCopy ? copyRichContent(richSkillCopy, { notify }) : copyText(selectedText, { notify }));
    },
  });

  return entries;
}

export interface EvaluatedMessageContextMenu {
  readonly open: true;
  readonly point: ContextMenuPoint;
  readonly items: readonly ContextMenuItem[];
  readonly ariaLabel: string;
  readonly minWidth?: number;
  readonly selectedText: string;
}

/** 评估消息行右键事件：放行图片/视频/文件链接与子菜单，优先匹配正文非空选区菜单，否则打开消息级菜单。 */
export function evaluateMessageContextMenuEvent({
  event,
  container,
  item,
  threadId,
  canQuote,
  onQuoteMessage,
  messageMenuItems,
}: {
  readonly event: MouseEvent<HTMLElement>;
  readonly container: HTMLElement | null;
  readonly item: TranscriptItem;
  readonly threadId: string | null;
  readonly canQuote: boolean;
  readonly onQuoteMessage?: (payload: MessageQuoteSelectionPayload) => void;
  readonly messageMenuItems: readonly ContextMenuItem[];
}): EvaluatedMessageContextMenu | null {
  if (event.defaultPrevented) return null;
  if (event.target instanceof Element && event.target.closest(NON_MESSAGE_MENU_TARGET_SELECTOR)) {
    return null;
  }

  const selection = typeof window !== "undefined" && typeof window.getSelection === "function" ? window.getSelection() : null;
  const selectedText = readSelectionWithinNode(container);
  const keyboardTrigger = event.clientX === 0 && event.clientY === 0;
  const selectionHit = Boolean(selectedText) && (keyboardTrigger || selectionContainsPoint(selection, event.clientX, event.clientY, event.target));

  event.preventDefault();
  const point = resolveContextMenuAnchorPoint(event.clientX, event.clientY, event.target, container);

  if (selectionHit) {
    return {
      open: true,
      point,
      items: buildBodySelectionMenuItems({ container, selection, selectedText, item, threadId, canQuote, onQuoteMessage }),
      ariaLabel: "文本操作",
      minWidth: COMPACT_CONTEXT_MENU_MIN_WIDTH,
      selectedText,
    };
  }

  return {
    open: true,
    point,
    items: messageMenuItems,
    ariaLabel: "消息操作菜单",
    minWidth: COMPACT_CONTEXT_MENU_MIN_WIDTH,
    selectedText,
  };
}

export function resolveMarkdownVideoTarget(button: HTMLElement, remoteVideos?: readonly RemoteVideoAssetLike[]): VideoPreviewTarget | null {
  const posterImg = button.querySelector("img.message-video-poster");
  const poster = posterImg?.getAttribute("data-remote-media") || posterImg?.getAttribute("src") || "";
  const matched = (remoteVideos ?? []).find(video => video.poster === poster || (video.url && poster === `${video.url}/poster`));
  const src = matched?.url || (poster.endsWith("/poster") ? poster.slice(0, -"/poster".length) : "");
  if (!src) return null;
  const labelText = button.querySelector(".message-video-name")?.textContent?.trim() || matched?.name || "视频预览";
  return { src, poster: matched?.poster || poster || undefined, title: labelText };
}

export function readSelectionWithinNode(container: HTMLElement | null): string {
  if (!container || typeof window === "undefined" || typeof window.getSelection !== "function") return "";
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return "";
  const range = selection.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return "";
  return selection.toString().trim();
}

function toQuoteModelRef(quote: TopQuoteCard) {
  return {
    id: quote.id,
    kind: quote.kind,
    text: quote.text,
    preview: quote.preview,
    title: quote.title,
    role: quote.role,
    path: quote.sourcePath,
    lineRange: quote.lineRange,
    lineStart: quote.lineStart,
    lineEnd: quote.lineEnd,
    location: quote.location,
    fileKind: quote.fileKind,
  };
}

// 用户要求（quotes/render.js:23 & conversation.css:1674）：
// 去除所有已发送引用胶囊中的来源/角色信息描述（如“AI 回复”“我的消息”“思考过程”“错误详情”等）：
// - 带 sourcePath 的文件/Diff/文档/工作区整文件引用保持展示等宽文件名/路径与行号；
// - 无 sourcePath 的消息/代码引用直接展示单行摘录文本，仅当摘录为空时兜底回退。
export function resolveStaticQuoteDisplayText(quote: TopQuoteCard): string {
  const ref = toQuoteModelRef(quote);
  if (quote.sourcePath) {
    const short = quotesModelRuntime.quoteShortLabel?.(ref);
    if (short) return short;
    const base = quote.sourcePath.split(/[\\/]/).at(-1) || quote.sourcePath;
    return quote.lineRange ? `${base} ${quote.lineRange}` : base;
  }
  const preview = quotesModelRuntime.quotePreviewText?.(ref) || quote.preview || quote.text || "";
  const singleLine = preview.replace(/\s+/g, " ").trim();
  return singleLine || "引用内容";
}

export function resolveQuoteIconMeta(quote: TopQuoteCard): { readonly name: "file" | "terminal" | "alertTriangle" | "quote"; readonly colorClass: string } {
  if (quote.role === "error") return { name: "alertTriangle", colorClass: "text-danger-text" };
  if (quote.kind === "diff") return { name: "file", colorClass: "text-warning-text" };
  if (quote.kind === "file" || quote.kind === "workspaceFile") return { name: "file", colorClass: "text-accent-text" };
  if (quote.kind === "code") return { name: "terminal", colorClass: "text-accent-text" };
  return { name: "quote", colorClass: "text-muted" };
}

export interface UserFileCapsuleEntry {
  readonly key: string;
  readonly path: string;
  readonly name: string;
  readonly isDir: boolean;
}

export function collectUserFileCapsules(item: TranscriptItem): readonly UserFileCapsuleEntry[] {
  const quotedRefs = (item.quotes ?? []).map(toQuoteModelRef);
  const rawPrompt = String(item.text ?? "");
  const rawCandidates: Array<{ path: string; name: string; isDir: boolean; isUploadAttachment: boolean }> = [];

  for (const mention of item.fileMentions ?? []) {
    if (!mention.path) continue;
    rawCandidates.push({
      path: mention.path,
      name: mention.path.split(/[\\/]/).at(-1) || mention.path,
      isDir: mention.isDir === true,
      isUploadAttachment: false,
    });
  }

  for (const att of item.attachments ?? []) {
    if (att.kind !== "file" && att.kind !== "folder") continue;
    rawCandidates.push({
      path: att.path || att.name,
      name: att.name || (att.path ? att.path.split(/[\\/]/).at(-1) || att.path : "文件"),
      isDir: att.kind === "folder",
      isUploadAttachment: true,
    });
  }

  const seen = new Set<string>();
  const result: UserFileCapsuleEntry[] = [];
  for (const entry of rawCandidates) {
    if (!entry.isUploadAttachment) {
      // 用户拍板 OPT-011（items.js:54,112,116）：工作区原位整文件/目录引用与正文行内 `@path` 芯片不在文件胶囊层重复渲染（上传暂存附件不受影响）
      if (quotedRefs.length > 0 && quotesModelRuntime.isMentionOwnedByWorkspaceQuotes?.(entry.path, quotedRefs, "")) {
        continue;
      }
      if (rawPrompt && isMentionOwnedByInlineFileMentions(entry.path, rawPrompt, "")) {
        continue;
      }
    }
    const dedupKey = `${entry.path}\u0000${entry.name}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    result.push({ key: dedupKey, path: entry.path, name: entry.name, isDir: entry.isDir });
  }
  return result;
}

/**
 * 用户消息第 2 层：文件/文件夹胶囊层（.user-file-attachments，对齐 items.js:59 & conversation.css:846）：
 * - 与第 1 层图片/视频（.user-attachments）物理分离，避免被 80px/50px 图片高度拉高；
 * - 单行横向滚动（flex-nowrap overflow-x-auto），单胶囊保持 32px 紧凑高度且 flex-none 不压缩，
 *   桌面端 max-w 200px、手机 <=760px 收紧至 168px；图标复用 @elves/ui FileIcon 按格式着浅深双色，不设原生 title。
 */
export function UserFileAttachmentsStrip({
  files,
  onOpenFileLink,
}: {
  readonly files: readonly UserFileCapsuleEntry[];
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
}) {
  if (files.length === 0) return null;
  return (
    <div
      data-role="user-file-attachments"
      className="user-file-attachments flex max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto [scrollbar-width:thin]"
    >
      {files.map(entry => {
        const accessibleLabel = `${entry.isDir ? "文件夹" : "文件"}：${entry.name}`;
        const content = (
          <>
            {/* 对齐 6072e9be6 conversation.css:853：已发送文件胶囊图标固定 16px。 */}
            <FileIcon path={entry.path} folder={entry.isDir} size={16} />
            <span className="min-w-0 truncate">{entry.name}</span>
          </>
        );
        const pillClass =
          "message-file-attachment elves-focus-ring inline-flex min-h-8 max-w-[min(100%,200px)] max-[760px]:max-w-[168px] flex-none items-center gap-1.5 rounded-[16px] border border-line bg-[color-mix(in_srgb,var(--text)_6%,var(--side))] px-2.5 py-[5px] text-[0.85714rem] leading-[20px] text-fg select-none [-webkit-user-select:none]";
        if (onOpenFileLink && !entry.isDir) {
          return (
            <button
              key={entry.key}
              type="button"
              data-role="user-file-capsule"
              data-file-path={entry.path}
              aria-label={accessibleLabel}
              onClick={() => onOpenFileLink(entry.path)}
              className={cn(pillClass, "cursor-pointer hover:bg-hover")}
            >
              {content}
            </button>
          );
        }
        return (
          <span key={entry.key} data-role="user-file-capsule" data-file-path={entry.path} aria-label={accessibleLabel} className={pillClass}>
            {content}
          </span>
        );
      })}
    </div>
  );
}

/**
 * 消息底部操作栏（.message-action-space / .message-actions，对齐 message-actions.js:74-136 & conversation.css:989,997,1007）：
 * - 用户要求相邻图标可见图形净距视觉对齐“图标到日期”的净距（gap:0，按钮宽 26px / 移动 28px，紧邻按钮一侧的 .message-time 留白 7px / 移动 8px）；
 * - 用户要求（UI-003，conversation.css:997,1007）：悬停消息操作栏与回复 ⋯ 按钮仅在悬停、菜单展开或键盘导航态 :focus-visible 下可见，
 *   避免鼠标点完复制/编辑移开后仍因 :focus-within 滞留不消失；触屏始终可见；
 * - 用户要求（message-actions.js:124）：仅通过已结束 Codex 主会话回复下方 ⋯ 菜单提供“分支到新聊天”，侧边/子智能体与 Antigravity 不创建该按钮。
 */
export function MessageActionBar({
  item,
  isUser,
  canCopy,
  canEdit,
  canFork,
  onCopy,
  onEdit,
  onFork,
}: {
  readonly item: TranscriptItem;
  readonly isUser: boolean;
  readonly canCopy: boolean;
  readonly canEdit: boolean;
  readonly canFork: boolean;
  readonly onCopy: () => void;
  readonly onEdit?: () => void;
  readonly onFork?: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const timestamp = useMemo(() => formatMessageTimestamp(item.createdAtMs), [item.createdAtMs]);

  if (!canCopy && !canEdit && !canFork && !timestamp) return null;

  const hasButtons = canCopy || canEdit || canFork;
  const forkMenuItems: PopoverMenuItem[] = canFork
    ? [
        {
          id: "fork-turn",
          label: "分支到新聊天",
          // 按 v0.1.3 基线还原（UIP-0149）：助手回复 ⋯ 菜单「分支到新聊天」图标尺寸 13px×13px（外层 .menu-icon 保持 1em 缩放，桌面与手机共用）
          icon: <Icon name="gitBranch" size="13px" />,
          onSelect: () => {
            setMenuOpen(false);
            onFork?.();
          },
        },
      ]
    : [];

  // 用户要求（6072e9be6:conversation.css:4,988-1058）：
  // - 按钮宽 26px（移动/触屏 28px）、高跟随 --control-inline-size（桌面 28px / 移动 32px），gap:0，按下 opacity 0.65，无悬停灰底；
  // - 相邻图标可见图形净距视觉对齐“图标到日期”的净距：紧邻按钮一侧的 .message-time 补齐单侧留白 7px（移动/触屏 8px）；
  // - PC 端助手回复底部复制按钮常显，⋯ 与时间随整条消息悬停/菜单展开/键盘焦点显现；用户操作栏随悬停/键盘焦点显现；触屏与 <=760px 均常显。
  const actionBtnClass =
    "message-action-button elves-focus-ring grid h-[var(--control-inline-size,28px)] w-[26px] max-[760px]:w-[28px] [@media(hover:none)]:w-[28px] [@media(pointer:coarse)]:w-[28px] cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-muted hover:text-fg active:opacity-65 focus-visible:opacity-100";

  // 按 v0.1.3 基线还原（UIP-0144、UIP-0147）：显隐透明度过渡统一为 opacity 150ms ease（非 Tailwind 默认 cubic-bezier）
  const opacityTransitionClass = "transition-[opacity] duration-150 ease-[ease] motion-reduce:transition-none";

  const hoverRevealClass =
    "opacity-0 group-hover/msg:opacity-100 group-has-[:focus-visible]/msg:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:opacity-100 max-[760px]:opacity-100";

  return (
    <div
      data-role="message-action-space"
      // 按 v0.1.3 基线还原（UIP-0143、UIP-0145）：外层 .message-action-space 恢复块级占位，避免把 .message-actions 压缩为内容宽
      className="message-action-space block min-h-[var(--control-inline-size,28px)] w-full"
    >
      <div
        data-role="message-actions"
        data-menu-open={menuOpen ? "true" : "false"}
        aria-label="消息操作"
        className={cn(
          // 按 v0.1.3 基线还原（UIP-0143、UIP-0145、UIP-0146、UIP-0165）：
          // .message-actions 恢复块级 display: flex（宽占满整行、min-width: 0px）；仅用户操作栏带 opacity 150ms ease，
          // 助手操作栏保持无 transition（all 0s ease）并继承助手消息 1.625 行高（17.8749px，桌面与手机共用）
          "message-actions flex w-full min-w-0 min-h-[var(--control-inline-size,28px)] items-center gap-0 text-[0.78571rem] text-muted select-none [-webkit-user-select:none]",
          !isUser && "leading-[1.625]",
          isUser &&
            cn(
              "user-message-action justify-end",
              opacityTransitionClass,
              menuOpen
                ? "opacity-100"
                : "opacity-0 group-hover/msg:opacity-100 group-has-[:focus-visible]/msg:opacity-100 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:opacity-100 max-[760px]:opacity-100",
            ),
        )}
      >
        {isUser && timestamp ? (
          <time
            dateTime={timestamp.iso}
            title={timestamp.title}
            className={cn(
              "message-time whitespace-nowrap tabular-nums text-muted",
              hasButtons && "mr-[7px] max-[760px]:mr-2 [@media(hover:none)]:mr-2 [@media(pointer:coarse)]:mr-2",
            )}
          >
            {timestamp.text}
          </time>
        ) : null}

        {canCopy ? (
          <button
            type="button"
            data-action="copy"
            title={isUser ? "复制用户消息" : "复制回复"}
            aria-label={isUser ? "复制用户消息" : "复制回复"}
            onClick={onCopy}
            className={actionBtnClass}
          >
            {/* 对齐 6072e9be6 conversation.css:1006：消息操作栏图标统一 16px。 */}
            <Icon name="copy" size={16} />
          </button>
        ) : null}

        {canEdit && onEdit ? (
          <button type="button" data-action="edit" title="编辑并再次发送" aria-label="编辑并再次发送" onClick={onEdit} className={actionBtnClass}>
            {/* 对齐 6072e9be6 conversation.css:1006：消息操作栏编辑图标统一 16px。 */}
            <Icon name="edit" size={16} />
          </button>
        ) : null}

        {canFork && onFork ? (
          <PopoverMenu
            items={forkMenuItems}
            open={menuOpen}
            onOpenChange={setMenuOpen}
            side="bottom"
            // 按 v0.1.3 基线还原（UIP-0148 / UIP-0162，baseline-src message-actions.js:87-94 & ui/popup.js:225-245）：
            // 助手回复 ⋯ 弹层菜单无障碍名称为「更多操作」并配合 PopoverMenu 仅暴露单层 role="menu"（1 条「分支到新聊天」菜单项，桌面与手机共用）
            menuLabel="更多操作"
            trigger={
              <button
                type="button"
                data-action="more"
                data-role="message-more-button"
                title="更多操作"
                aria-label="更多操作"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                className={cn(
                  actionBtnClass,
                  "message-more-button",
                  !isUser && opacityTransitionClass,
                  !isUser && (menuOpen ? "opacity-100" : hoverRevealClass),
                )}
              >
                <Icon name="moreHorizontal" size={16} />
              </button>
            }
          />
        ) : null}

        {!isUser && timestamp ? (
          <time
            dateTime={timestamp.iso}
            title={timestamp.title}
            className={cn(
              "message-time whitespace-nowrap tabular-nums text-muted",
              hasButtons && "ml-[7px] max-[760px]:ml-2 [@media(hover:none)]:ml-2 [@media(pointer:coarse)]:ml-2",
              opacityTransitionClass,
              menuOpen ? "opacity-100" : hoverRevealClass,
            )}
          >
            {timestamp.text}
          </time>
        ) : null}
      </div>
    </div>
  );
}
