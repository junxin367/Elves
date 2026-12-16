import { Icon, cn } from "@elves/ui";
import type { ComposerAttachmentRef } from "./conversationCoreModel";

export interface ComposerAttachmentsBarProps {
  readonly attachments: readonly ComposerAttachmentRef[];
  readonly stagedDowngradeNote?: string;
  readonly disabled?: boolean;
  readonly onRemoveAttachment?: (attachmentId: string) => void;
  readonly onPreviewImage?: (attachment: ComposerAttachmentRef) => void;
  readonly className?: string;
}

function formatAttachmentSize(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

/**
 * 输入区附件预览条（与引用条物理分离）：
 * - 上层展示图片缩略图与视频封面预览（支持点击放大预览与移除）；
 * - 下层展示文件/文件夹胶囊（附体积与移除按钮），避免图片高度拉高文件胶囊；
 * - 跨后端切换（如 Codex 暂存图切往 Claude/AGY）时展示暂存图降级提示。
 */
export function ComposerAttachmentsBar({
  attachments,
  stagedDowngradeNote = "",
  disabled = false,
  onRemoveAttachment,
  onPreviewImage,
  className,
}: ComposerAttachmentsBarProps) {
  if (attachments.length === 0 && !stagedDowngradeNote) return null;

  const mediaAttachments = attachments.filter(att => att.kind === "image" || att.kind === "staged-image" || att.kind === "video");
  const fileAttachments = attachments.filter(att => att.kind === "file" || att.kind === "folder");

  return (
    <div data-role="composer-attachments-bar" className={cn("flex flex-col gap-1.5 px-3 pt-2.5", className)}>
      {mediaAttachments.length > 0 ? (
        <div data-role="composer-media-attachments" className="flex flex-wrap items-center gap-2">
          {mediaAttachments.map(att => {
            const isVideo = att.kind === "video";
            const thumbSrc = isVideo ? att.posterUrl : att.previewUrl || att.dataUrl;
            return (
              <div
                key={att.id}
                data-role="composer-media-item"
                data-attachment-kind={att.kind}
                className="group relative h-14 w-14 shrink-0 overflow-hidden rounded-[8px] border border-line bg-side"
              >
                {thumbSrc ? (
                  <button
                    type="button"
                    disabled={disabled || isVideo || !onPreviewImage}
                    aria-label={isVideo ? `视频附件 ${att.name}` : `预览图片 ${att.name}`}
                    onClick={() => {
                      if (!isVideo) onPreviewImage?.(att);
                    }}
                    className="elves-focus-ring block h-full w-full cursor-pointer border-0 bg-transparent p-0 disabled:cursor-default"
                  >
                    <img src={thumbSrc} alt={att.name} className="h-full w-full object-cover" />
                  </button>
                ) : (
                  <div className="flex h-full w-full flex-col items-center justify-center gap-0.5 px-1 text-muted">
                    <Icon name={isVideo ? "play" : "file"} size={16} />
                    <span className="max-w-full truncate text-[9px]">{att.name}</span>
                  </div>
                )}

                {isVideo ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-1 bottom-1 inline-flex h-4 w-4 items-center justify-center rounded-full bg-black/65 text-white"
                  >
                    <Icon name="play" size={9} />
                  </span>
                ) : null}

                {onRemoveAttachment ? (
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={`移除附件 ${att.name}`}
                    onClick={() => onRemoveAttachment(att.id)}
                    className="elves-focus-ring absolute top-0.5 right-0.5 inline-grid h-4 w-4 cursor-pointer place-items-center rounded-full border-0 bg-black/70 text-white hover:bg-black/90 disabled:opacity-40"
                  >
                    <Icon name="close" size={9} />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {fileAttachments.length > 0 ? (
        <div data-role="composer-file-attachments" className="flex flex-wrap items-center gap-1.5">
          {fileAttachments.map(att => {
            const sizeLabel = formatAttachmentSize(att.sizeBytes);
            return (
              <span
                key={att.id}
                data-role="composer-file-capsule"
                data-attachment-kind={att.kind}
                title={att.path || att.name}
                className="inline-flex h-6 max-w-[230px] items-center gap-1 rounded-[6px] border border-line bg-side px-2 text-[length:var(--menu-description-font-size,11px)] text-fg select-none"
              >
                <Icon name={att.kind === "folder" ? "folder" : "file"} size={12} className="shrink-0 text-muted" />
                <span className="truncate">{att.name}</span>
                {sizeLabel ? <span className="shrink-0 tabular-nums text-muted">{sizeLabel}</span> : null}
                {onRemoveAttachment ? (
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={`移除附件 ${att.name}`}
                    onClick={() => onRemoveAttachment(att.id)}
                    className="elves-focus-ring inline-grid h-4 w-4 shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-hover hover:text-fg disabled:opacity-40"
                  >
                    <Icon name="close" size={10} />
                  </button>
                ) : null}
              </span>
            );
          })}
        </div>
      ) : null}

      {stagedDowngradeNote ? (
        <div
          role="status"
          data-role="staged-image-downgrade-note"
          className="flex items-center gap-1.5 text-[length:var(--menu-description-font-size,11px)] text-warning-text"
        >
          <Icon name="info" size={12} className="shrink-0" />
          <span>{stagedDowngradeNote}</span>
        </div>
      ) : null}
    </div>
  );
}
