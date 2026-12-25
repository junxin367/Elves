import {
  COMPACT_CONTEXT_MENU_MIN_WIDTH,
  type ContextMenuItem,
  type ContextMenuPoint,
  FileIcon,
  Icon,
  cn,
  copyRichContent,
  copyText,
  platformContextShortcuts,
  selectionContainsPoint,
  serializeRichSkillSelection,
  shouldYieldToNativeTouchMenu,
  showToast,
} from "@elves/ui";
import type { MouseEvent } from "react";
import * as quotesModelModule from "../../../../../assets/harness/features/quotes/model.js";
import type { RemoteVideoAssetLike } from "../../engines/markdown";
import { extractSelectionQuoteCandidate, isMentionOwnedByInlineFileMentions, quoteIconName } from "./composerFileMentions";
import type { TopQuoteCard, TranscriptItem, TranscriptMediaAsset } from "./conversationModel";
import type { MessageQuoteSelectionPayload, VideoPreviewTarget } from "./conversationPaneTypes";
import type { TranscriptEventPayload } from "./TranscriptEventLine";

interface QuotesModelRuntimeExt {
  readonly isMentionOwnedByWorkspaceQuotes?: (mentionPath: string, quotedRefs: readonly unknown[], threadCwd?: string) => boolean;
  readonly quotePreviewText?: (quote: unknown) => string;
  readonly quoteShortLabel?: (quote: unknown) => string;
}

const quotesModelRuntime = quotesModelModule as unknown as QuotesModelRuntimeExt;

export interface UserMissingImagePlaceholder {
  readonly id: string;
  readonly source?: string;
  readonly label: string;
}

export interface ReconnectingStatusInfo {
  readonly label: string;
  readonly detail: string;
}

export interface QuestionReplyEntry {
  readonly question: string;
  readonly answer: string | null;
  readonly header?: string;
  readonly options?: readonly string[];
  readonly hasOptionSchema?: boolean;
  readonly multi?: boolean;
  readonly questionItemId?: string;
  readonly images?: readonly TranscriptMediaAsset[];
}

export interface ExtendedTranscriptItem extends TranscriptItem {
  readonly pendingSteering?: boolean;
  readonly eventPayload?: TranscriptEventPayload;
  readonly questionReplies?: readonly QuestionReplyEntry[];
  /** 按 6072e9be6 恢复（LP-0240 / LP-0640）：标记三实例问答回答气泡来源（claude / antigravity / codex）。 */
  readonly questionReplySource?: "claude" | "antigravity" | "codex";
  /** 按 6072e9be6 恢复（LP-0621）：旧位置 assets/harness/features/messages/items.js:56-58；透传当前会话 cwd 供文件胶囊去重兼容相对/绝对路径。 */
  readonly threadCwd?: string;
  /** 按 6072e9be6 恢复（LP-0621）：旧位置 assets/harness/features/messages/items.js:65-81；userMessage 缺失 remoteImages 的本地图片占位。 */
  readonly missingImagePlaceholders?: readonly UserMissingImagePlaceholder[];
  /** 按 6072e9be6 恢复（LP-0621）：旧位置 assets/harness/features/messages/items.js:170-217；Reconnecting X/Y 中文化重连状态条。 */
  readonly reconnectingStatus?: ReconnectingStatusInfo;
  /** 新受理用户消息单次纯透明度淡入标记（严格遵守 UI-021 零 transform，历史打开与虚拟滚动复挂载不重播）。 */
  readonly freshAcceptedEnter?: boolean;
  /** 实时运行中轮次首次完成时已编辑文件汇总卡单次纯透明度淡入标记（P7，遵守 UI-021 零 transform）。 */
  readonly editedFilesLiveEnter?: boolean;
}

// 排除媒体、文件链接、菜单及行内消息编辑器（.message-editor / contenteditable / textarea），
// 避免 <article onContextMenu> 劫持行内编辑框自带的剪切/复制/粘贴文本右键菜单。
export const NON_MESSAGE_MENU_TARGET_SELECTOR =
  'img, .message-image, .message-image-link, .mermaid-diagram-trigger, .message-video-preview, video, .local-file-reference, .local-file-link, [data-local-file-path], a.message-file-mention, [role="menu"], .message-editor, [data-role="message-edit-inline"], [contenteditable="true"], textarea, input';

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

/** 评估消息行右键事件：Android/触屏退让系统原生选字菜单，桌面端放行图片/视频/文件链接与子菜单，优先匹配正文非空选区菜单。 */
export function evaluateMessageContextMenuEvent({
  event,
  container,
  item,
  threadId,
  canQuote,
  isAndroidContainer,
  isDesktopClient,
  onQuoteMessage,
  messageMenuItems,
}: {
  readonly event: MouseEvent<HTMLElement>;
  readonly container: HTMLElement | null;
  readonly item: TranscriptItem;
  readonly threadId: string | null;
  readonly canQuote: boolean;
  readonly isAndroidContainer?: boolean;
  readonly isDesktopClient?: boolean;
  readonly onQuoteMessage?: (payload: MessageQuoteSelectionPayload) => void;
  readonly messageMenuItems: readonly ContextMenuItem[];
}): EvaluatedMessageContextMenu | null {
  if (event.defaultPrevented) return null;
  if (event.target instanceof Element && event.target.closest(NON_MESSAGE_MENU_TARGET_SELECTOR)) {
    return null;
  }

  // 用户要求对齐 6072e9be6 text-context-menu.js:21-26：Android / 触屏环境长按选字退让给系统原生菜单，不弹深色右键菜单也不 preventDefault。
  const g = typeof globalThis !== "undefined" ? (globalThis as Record<string, unknown>) : null;
  const detectedAndroid =
    Boolean(isAndroidContainer) ||
    typeof (g?.ElvesAndroid as { readonly postMessage?: unknown } | undefined)?.postMessage === "function" ||
    Boolean(g?.__ELVES_ANDROID__) ||
    (typeof document !== "undefined" && document.documentElement?.dataset?.platform === "android") ||
    (typeof navigator !== "undefined" && /ElvesAndroid/i.test(navigator.userAgent || ""));
  const nativeEvent = event.nativeEvent as PointerEvent | undefined;
  const coarseNoHover =
    typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(hover: none) and (pointer: coarse)").matches;
  if (
    shouldYieldToNativeTouchMenu({
      isAndroidContainer: detectedAndroid,
      pointerType: typeof nativeEvent?.pointerType === "string" ? nativeEvent.pointerType : null,
      isDesktopClient: Boolean(isDesktopClient),
      coarseNoHover,
    })
  ) {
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
  const resolvedPath = (quote as TopQuoteCard & { readonly resolvedPath?: string }).resolvedPath;
  return {
    id: quote.id,
    kind: quote.kind,
    text: quote.text,
    preview: quote.preview,
    title: quote.title,
    role: quote.role,
    path: quote.sourcePath,
    ...(typeof resolvedPath === "string" && resolvedPath ? { resolvedPath } : {}),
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

// 用户要求（UI-023）：编辑框顶部引用胶囊与已发送气泡顶部引用胶囊共用同一套图标与语义色真源（对齐 6072e9be6 quotes/model.js::quoteIconName、render.js:545,648 与 conversation.css:1658-1663）。
export function resolveQuoteIconMeta(quote: TopQuoteCard): {
  readonly name: "folder" | "file" | "fileChange" | "code" | "quote";
  readonly colorClass: string;
} {
  const raw = quoteIconName({ kind: quote.kind, path: quote.sourcePath, fileKind: quote.fileKind });
  const name = raw === "folder" ? "folder" : raw === "document" ? "file" : raw === "fileChange" ? "fileChange" : raw === "code" ? "code" : "quote";
  const colorClass =
    quote.role === "error"
      ? "text-danger-text"
      : quote.kind === "diff"
        ? "text-warning-text"
        : quote.kind === "file" || quote.kind === "workspaceFile" || quote.kind === "code"
          ? "text-accent-text"
          : "text-muted";
  return { name, colorClass };
}

export interface UserFileCapsuleEntry {
  readonly key: string;
  readonly path: string;
  readonly name: string;
  readonly isDir: boolean;
}

// 按 6072e9be6 恢复（LP-0621）：旧位置 assets/harness/features/messages/items.js:54-124；
// 文件胶囊去重传入当前会话 threadCwd 以兼容相对路径、Git 子目录与 WSL UNC，问答气泡不按正文行内 @path 去重。
export function collectUserFileCapsules(item: ExtendedTranscriptItem, explicitThreadCwd?: string): readonly UserFileCapsuleEntry[] {
  const quotedRefs = (item.quotes ?? []).map(toQuoteModelRef);
  const threadCwd = String(explicitThreadCwd ?? item.threadCwd ?? "").trim();
  const rawPrompt = item.questionReplies && item.questionReplies.length > 0 ? "" : String(item.text ?? "");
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
      path: att.path ?? "",
      name: att.name || (att.path ? att.path.split(/[\\/]/).at(-1) || att.path : "文件"),
      isDir: att.kind === "folder",
      isUploadAttachment: true,
    });
  }

  const seen = new Set<string>();
  const result: UserFileCapsuleEntry[] = [];
  for (const [idx, entry] of rawCandidates.entries()) {
    if (!entry.isUploadAttachment) {
      // 用户拍板 OPT-011（items.js:54,112,116）：工作区原位整文件/目录引用与正文行内 `@path` 芯片不在文件胶囊层重复渲染（上传暂存附件不受影响）
      if (quotedRefs.length > 0 && quotesModelRuntime.isMentionOwnedByWorkspaceQuotes?.(entry.path, quotedRefs, threadCwd)) {
        continue;
      }
      if (rawPrompt && isMentionOwnedByInlineFileMentions(entry.path, rawPrompt, threadCwd)) {
        continue;
      }
    }
    const dedupKey = entry.path ? `${entry.path}\u0000${entry.name}` : `external:${idx}\u0000${entry.name}`;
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
      className="user-file-attachments flex min-w-0 max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:thin]"
    >
      {files.map(entry => {
        const accessibleLabel = `${entry.isDir ? "文件夹" : "文件"}：${entry.name}`;
        const content = (
          <>
            {/* 对齐 6072e9be6 conversation.css:853：已发送文件胶囊图标固定 16px；用户要求（2026-12-22）：取消 "..." 改为 12px → 35% 尾部渐隐。 */}
            <FileIcon path={entry.path || entry.name} folder={entry.isDir} size={16} />
            <span className="user-file-attachment-label min-w-0 overflow-hidden whitespace-nowrap">{entry.name}</span>
          </>
        );
        const pillClass =
          // 用户要求（2026-12-25）：右对齐 flex 列内 .user-file-attachments 为 shrink-to-fit 容器，
          // 桌面端须采用不含 100% 百分比的确定上界 min(200px, calc(100vw - 84px))（与 workspace-app.css:994 行内芯片同规则），
          // 防止 Chromium/WebView2 计算固有宽度时忽略百分比上限而撑宽容器、让胶囊停在左侧留出大片空白。
          "message-file-attachment elves-focus-ring inline-flex min-h-8 max-w-[min(200px,calc(100vw_-_84px))] max-[760px]:max-w-[168px] flex-none items-center gap-1.5 rounded-[16px] border border-line bg-[color-mix(in_srgb,var(--text)_6%,var(--side))] px-2.5 py-[5px] text-[0.85714rem] leading-[20px] text-fg select-none [-webkit-user-select:none]";
        if (onOpenFileLink && !entry.isDir && entry.path) {
          return (
            <button
              key={entry.key}
              type="button"
              data-role="user-file-capsule"
              data-file-path={entry.path}
              aria-label={accessibleLabel}
              onClick={() => onOpenFileLink(entry.path)}
              // 用户要求（2026-12-22）：已发送消息的文件胶囊等去除 hover 高亮效果，仅保留手型光标与键盘焦点环。
              className={cn(pillClass, "cursor-pointer")}
            >
              {content}
            </button>
          );
        }
        return (
          <span key={entry.key} data-role="user-file-capsule" data-file-path={entry.path || undefined} aria-label={accessibleLabel} className={pillClass}>
            {content}
          </span>
        );
      })}
    </div>
  );
}
