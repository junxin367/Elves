import { FileIcon, Icon, PopoverMenu, type PopoverMenuItem, cn } from "@elves/ui";
import { useMemo, useState } from "react";
import * as quotesModelModule from "../../../../../assets/harness/features/quotes/model.js";
import { formatMessageTimestamp } from "../../../../../assets/harness/format.js";
import { isMentionOwnedByInlineFileMentions } from "./composerFileMentions";
import type { TopQuoteCard, TranscriptItem } from "./conversationModel";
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
            <FileIcon path={entry.path} folder={entry.isDir} size={15} />
            <span className="min-w-0 truncate">{entry.name}</span>
          </>
        );
        const pillClass =
          "message-file-attachment elves-focus-ring inline-flex min-h-8 max-w-[min(100%,200px)] max-[760px]:max-w-[168px] flex-none items-center gap-1.5 rounded-[16px] border border-line bg-side px-2.5 py-[5px] text-[length:var(--control-font-size-sm,12px)] text-fg select-none [-webkit-user-select:none]";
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
          icon: <Icon name="gitBranch" size={14} />,
          onSelect: () => {
            setMenuOpen(false);
            onFork?.();
          },
        },
      ]
    : [];

  const actionBtnClass =
    "message-action-button elves-focus-ring inline-grid h-7 w-[26px] max-[760px]:w-[28px] cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-muted hover:bg-hover hover:text-fg focus-visible:opacity-100";

  return (
    <div data-role="message-action-space" className={cn("message-action-space flex min-h-7 w-full items-center", isUser ? "justify-end" : "justify-start")}>
      <div
        data-role="message-actions"
        data-menu-open={menuOpen ? "true" : "false"}
        aria-label="消息操作"
        className={cn(
          "message-actions inline-flex items-center gap-0 select-none [-webkit-user-select:none] transition-opacity duration-150 motion-reduce:transition-none",
          isUser && "user-message-action",
          menuOpen ? "opacity-100" : "opacity-0 group-hover/msg:opacity-100 has-[:focus-visible]:opacity-100 [@media(hover:none)]:opacity-100",
        )}
      >
        {isUser && timestamp ? (
          <time
            dateTime={timestamp.iso}
            title={timestamp.title}
            className={cn(
              "message-time text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted",
              hasButtons && "mr-[7px] max-[760px]:mr-2",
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
            <Icon name="copy" size={15} />
          </button>
        ) : null}

        {canEdit && onEdit ? (
          <button type="button" data-action="edit" title="编辑并再次发送" aria-label="编辑并再次发送" onClick={onEdit} className={actionBtnClass}>
            <Icon name="edit" size={15} />
          </button>
        ) : null}

        {canFork && onFork ? (
          <PopoverMenu
            items={forkMenuItems}
            open={menuOpen}
            onOpenChange={setMenuOpen}
            side="bottom"
            align="start"
            menuLabel="回复更多操作"
            trigger={
              <button
                type="button"
                data-action="more"
                data-role="message-more-button"
                title="更多操作"
                aria-label="更多操作"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                className={cn(actionBtnClass, "message-more-button")}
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
              "message-time text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted",
              hasButtons && "ml-[7px] max-[760px]:ml-2",
            )}
          >
            {timestamp.text}
          </time>
        ) : null}
      </div>
    </div>
  );
}
