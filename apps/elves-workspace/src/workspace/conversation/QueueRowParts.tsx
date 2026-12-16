import { Button, FileIcon, Icon } from "@elves/ui";
import type { ComposerAttachmentRef } from "./conversationCoreModel";
import type { QueuedEditRecoveryState } from "./transcriptFeaturesModel";

export function QueuedEditRecoveryBanner({
  recovery,
  readOnly,
  busy,
  onCheck,
  onCopyDraft,
  onResume,
  onDismiss,
  onManualUnlock,
}: {
  readonly recovery: QueuedEditRecoveryState;
  readonly readOnly: boolean;
  readonly busy: boolean;
  readonly onCheck?: (editId: string) => void;
  readonly onCopyDraft?: (draftText: string) => void;
  readonly onResume?: (editId: string) => void;
  readonly onDismiss?: (editId: string) => void;
  readonly onManualUnlock?: (editId: string) => void;
}) {
  // 连续切换编辑时可能存在多层 previousEdit 栈：自底向上核对每条，已结束的条目直接剥离；
  // 用户明确要求移除旧队列冲突结束提示，不再为其写入冲突恢复记录。
  if (recovery.editState === "committed" || recovery.editState === "canceled") {
    return null;
  }

  const statusText = recovery.error
    ? recovery.error
    : recovery.operationPending
      ? "本机仍在处理此次编辑，请稍后再次核对。"
      : recovery.canDismiss
        ? "无法确认上次保存或恢复是否完成。请先核对会话和当前队列；需要保留的修改请先复制。"
        : "检测到未完成的排队编辑记录，请核对后继续或解除锁定。";

  return (
    <div
      role="status"
      data-role="queued-edit-recovery-banner"
      data-edit-id={recovery.editId}
      className="queued-edit-recovery min-w-0 px-[10px] py-[8px] text-[0.85714rem] leading-[1.5] text-muted"
    >
      <div className="queued-edit-recovery-text my-1 flex items-center gap-1.5 break-words whitespace-normal text-fg">
        <Icon name="alertTriangle" size={14} className="shrink-0 text-warning-text" />
        <span className="min-w-0">{statusText}</span>
      </div>
      <div className="queued-edit-recovery-actions flex flex-wrap items-center gap-x-2 gap-y-1">
        {onCheck ? (
          <Button variant="text" size="sm" compact disabled={Boolean(recovery.loading)} onClick={() => onCheck(recovery.editId)}>
            {recovery.loading ? "核对中…" : "核对编辑状态"}
          </Button>
        ) : null}
        {recovery.draftText && onCopyDraft ? (
          <Button variant="text" size="sm" compact onClick={() => onCopyDraft(recovery.draftText!)}>
            复制修改文字
          </Button>
        ) : null}
        {recovery.canResume && onResume ? (
          <Button variant="text" size="sm" compact disabled={readOnly || busy || Boolean(recovery.loading)} onClick={() => onResume(recovery.editId)}>
            继续编辑
          </Button>
        ) : null}
        {recovery.canDismiss && onDismiss ? (
          <Button variant="text" size="sm" compact disabled={readOnly || busy || Boolean(recovery.loading)} onClick={() => onDismiss(recovery.editId)}>
            结束待确认编辑
          </Button>
        ) : null}
        {recovery.error && !recovery.loading && onManualUnlock ? (
          <Button variant="text" size="sm" compact disabled={readOnly || busy} onClick={() => onManualUnlock(recovery.editId)}>
            已人工确认
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 队列单行双附件紧凑预览（Q-03，对齐 attachments.js:1443 与 conversation.css:1211-1219）：
 * - 行内媒体 `20×20px` 缩略图 + 独立 `+N` 徽章；
 * - 文件/文件夹芯片 `max-w-[160px] max-[760px]:max-w-[110px]` + `14px FileIcon` + 名称与 `+N` 计数；
 * - 保持 20px 紧凑高度对齐单行队列（PC 34px / 手机 36px），不挤压右侧引导/更多操作按钮。
 */
export function QueuedInlineAttachments({ attachments }: { readonly attachments?: readonly ComposerAttachmentRef[] }) {
  if (!attachments || attachments.length === 0) return null;
  const media = attachments.filter(att => att.kind === "image" || att.kind === "staged-image" || att.kind === "video");
  const files = attachments.filter(att => att.kind === "file" || att.kind === "folder");
  if (media.length === 0 && files.length === 0) return null;

  const firstMedia = media[0];
  const firstFile = files[0];
  const mediaThumb = firstMedia
    ? firstMedia.kind === "video"
      ? firstMedia.posterUrl || firstMedia.previewUrl
      : firstMedia.previewUrl || firstMedia.dataUrl
    : "";

  return (
    <span
      data-role="queued-message-attachments"
      className="queued-message-attachments inline-flex h-5 max-w-[50%] min-w-0 shrink items-center gap-1 overflow-hidden select-none"
    >
      {firstMedia ? (
        <span className="queued-message-attachment-group inline-flex shrink-0 items-center gap-1">
          {mediaThumb ? (
            <img
              src={mediaThumb}
              alt={firstMedia.name}
              className="queued-message-attachment block h-5 w-5 shrink-0 rounded-[4px] border border-line object-cover"
            />
          ) : (
            <span className="queued-message-attachment inline-grid h-5 w-5 shrink-0 place-items-center rounded-[4px] border border-line bg-side text-muted">
              <Icon name={firstMedia.kind === "video" ? "play" : "image"} size={12} />
            </span>
          )}
          {media.length > 1 ? (
            <span className="queued-message-attachment-count inline-flex h-5 shrink-0 items-center justify-center rounded-[4px] border border-line bg-[color-mix(in_srgb,var(--text)_5%,transparent)] px-1 text-[0.71429rem] leading-none tabular-nums text-muted">
              +{media.length - 1}
            </span>
          ) : null}
        </span>
      ) : null}

      {firstFile ? (
        <span
          aria-label={files.length > 1 ? `${firstFile.name} 等 ${files.length} 个文件` : firstFile.name}
          className="queued-message-file-attachment inline-flex h-5 max-w-[160px] max-[760px]:max-w-[110px] min-w-0 shrink items-center gap-1 rounded-[4px] border border-line bg-[color-mix(in_srgb,var(--text)_5%,transparent)] pr-1.5 pl-1 text-[0.78571rem] leading-none text-muted"
        >
          <FileIcon path={firstFile.path || firstFile.name} folder={firstFile.kind === "folder"} tab size={14} className="shrink-0" />
          <span className="queued-message-file-name min-w-0 truncate text-fg">{firstFile.name}</span>
          {files.length > 1 ? <span className="queued-message-file-count shrink-0 text-[0.71429rem] tabular-nums text-muted">+{files.length - 1}</span> : null}
        </span>
      ) : null}
    </span>
  );
}
