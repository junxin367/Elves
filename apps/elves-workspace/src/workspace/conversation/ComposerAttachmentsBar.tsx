import { ContextMenu, FileIcon, Icon, cn, copyImage } from "@elves/ui";
import type { ComposerAttachmentRef } from "./conversationCoreModel";

export interface ComposerAttachmentsBarProps {
  readonly attachments: readonly ComposerAttachmentRef[];
  readonly stagedDowngradeNote?: string;
  readonly disabled?: boolean;
  readonly onRemoveAttachment?: (attachmentId: string) => void;
  readonly onPreviewImage?: (attachment: ComposerAttachmentRef) => void;
  readonly onPreviewVideo?: (attachment: ComposerAttachmentRef) => void;
  readonly onCopyImageNotice?: (message: string, isError?: boolean) => void;
  readonly className?: string;
}

function ImageAttachmentTile({
  att,
  disabled,
  onPreviewImage,
  onCopyImageNotice,
}: {
  readonly att: ComposerAttachmentRef;
  readonly disabled: boolean;
  readonly onPreviewImage?: (attachment: ComposerAttachmentRef) => void;
  readonly onCopyImageNotice?: (message: string, isError?: boolean) => void;
}) {
  const thumbSrc = att.previewUrl || att.dataUrl || "";
  const previewButton = (
    <button
      type="button"
      disabled={disabled || !onPreviewImage || !thumbSrc}
      aria-label={`预览图片 ${att.name}`}
      onClick={() => onPreviewImage?.(att)}
      className={cn(
        "composer-attachment-preview elves-focus-ring block h-20 w-20 max-[760px]:h-10 max-[760px]:w-10 rounded-[8px] border-0 bg-transparent p-0",
        thumbSrc && onPreviewImage && !disabled ? "cursor-zoom-in" : "cursor-default",
      )}
    >
      {thumbSrc ? (
        <img src={thumbSrc} alt={att.name} className="composer-attachment-image block h-full w-full rounded-[8px] border border-line object-cover" />
      ) : (
        <span className="composer-local-attachment-icon grid h-full w-full place-items-center rounded-[8px] border border-line bg-[color-mix(in_srgb,var(--text)_7%,var(--composer-bg,var(--side)))] text-muted">
          <Icon name="image" size={24} className="max-[760px]:h-5 max-[760px]:w-5" />
        </span>
      )}
    </button>
  );

  if (!thumbSrc) return previewButton;

  return (
    <ContextMenu
      minWidth={112}
      ariaLabel={`图片 ${att.name} 右键菜单`}
      items={[
        {
          id: "copy-image",
          label: "复制图片",
          icon: <Icon name="copy" size={14} />,
          onSelect: () => {
            void copyImage({ src: thumbSrc }, { notify: onCopyImageNotice });
          },
        },
      ]}
    >
      <div
        onContextMenu={event => {
          event.stopPropagation();
        }}
      >
        {previewButton}
      </div>
    </ContextMenu>
  );
}

/**
 * 输入区统一附件预览流（C-04 + I-06 + V-03，对齐 6072e9be6 conversation.css:1220-1249 与 attachments.js）：
 * - 用户要求 PC 端编辑框上方附件（图片、视频、文件、文件夹）统一在单个 `.composer-attachments` 流内呈现 80×80px（gap 12px）；
 *   手机（<=760px）保持 40×40px 紧凑尺寸（gap 8px）；超 2 行后在列表内部滚动；
 * - 图片支持点击预览与 112px 紧凑右键菜单「复制图片」；视频支持点击预览并居中叠加 28×28px（手机 20×20px）播放徽章与底部文件名；
 * - 文件/文件夹采用圆角 8px 图标方盒（彩色 FileIcon）+ 底部居中 `<figcaption>`；
 * - 移除 `×` 按钮外探在右上角 `-6px/-5px`（外层 `<figure>` 严禁 `overflow-hidden`），实心 `--composer-bg` 底色 + 边框。
 */
export function ComposerAttachmentsBar({
  attachments,
  stagedDowngradeNote = "",
  disabled = false,
  onRemoveAttachment,
  onPreviewImage,
  onPreviewVideo,
  onCopyImageNotice,
  className,
}: ComposerAttachmentsBarProps) {
  if (attachments.length === 0 && !stagedDowngradeNote) return null;

  return (
    <div data-role="composer-attachments-bar" className={cn("flex flex-col", disabled && "attachments-locked", className)}>
      {attachments.length > 0 ? (
        <div
          data-role="composer-attachments-list"
          className={cn(
            "composer-attachments mb-2 flex max-h-[calc(80px*2+64px)] flex-wrap gap-3 overflow-y-auto overscroll-contain pt-[6px] pr-[6px]",
            "max-[760px]:max-h-[calc(40px*2+64px)] max-[760px]:gap-2 max-[760px]:pt-[5px] max-[760px]:pr-[5px]",
          )}
        >
          {attachments.map(att => {
            const isImage = att.kind === "image" || att.kind === "staged-image";
            const isVideo = att.kind === "video";
            const isLocal = !isImage;
            const posterSrc = isVideo ? att.posterUrl || att.previewUrl || "" : "";

            return (
              <figure
                key={att.id}
                data-role={isImage || isVideo ? "composer-media-item" : "composer-file-capsule"}
                data-attachment-kind={att.kind}
                className={cn(
                  "composer-attachment relative m-0 shrink-0 w-20 max-[760px]:w-10",
                  isLocal ? "composer-local-attachment min-h-[100px] max-[760px]:min-h-[60px]" : "h-20 max-[760px]:h-10",
                  disabled && "opacity-70",
                )}
              >
                {isImage ? (
                  <ImageAttachmentTile att={att} disabled={disabled} onPreviewImage={onPreviewImage} onCopyImageNotice={onCopyImageNotice} />
                ) : isVideo ? (
                  <button
                    type="button"
                    disabled={disabled || !onPreviewVideo}
                    aria-label={`预览视频 ${att.name}`}
                    onClick={() => onPreviewVideo?.(att)}
                    className={cn(
                      "composer-attachment-preview composer-video-preview-trigger elves-focus-ring relative block h-20 w-20 max-[760px]:h-10 max-[760px]:w-10 overflow-hidden rounded-[8px] border border-line bg-[color-mix(in_srgb,var(--text)_7%,var(--composer-bg,var(--side)))] p-0",
                      onPreviewVideo && !disabled ? "cursor-pointer" : "cursor-default",
                    )}
                  >
                    {posterSrc ? (
                      <img src={posterSrc} alt={att.name} className="composer-video-poster block h-full w-full object-cover" />
                    ) : (
                      <span className="grid h-full w-full place-items-center text-muted">
                        <FileIcon path={att.path || att.name} kind="video" size={24} className="max-[760px]:h-5 max-[760px]:w-5" />
                      </span>
                    )}
                    <span
                      aria-hidden="true"
                      className="composer-video-play-badge pointer-events-none absolute top-1/2 left-1/2 grid h-7 w-7 max-[760px]:h-5 max-[760px]:w-5 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-black/56 text-white shadow-[0_1px_3px_#0005]"
                    >
                      <Icon name="play" size={16} className="max-[760px]:h-3 max-[760px]:w-3" />
                    </span>
                  </button>
                ) : (
                  <div
                    title={att.path || att.name}
                    className="composer-attachment-preview composer-local-attachment-icon grid h-20 w-20 max-[760px]:h-10 max-[760px]:w-10 place-items-center rounded-[8px] border border-line bg-[color-mix(in_srgb,var(--text)_7%,var(--composer-bg,var(--side)))] text-muted"
                  >
                    <FileIcon path={att.path || att.name} folder={att.kind === "folder"} size={24} className="max-[760px]:h-5 max-[760px]:w-5" />
                  </div>
                )}

                {isLocal ? (
                  <figcaption
                    title={att.path || att.name}
                    className="mt-1 block w-20 max-[760px]:w-10 truncate text-center text-[0.71429rem] leading-[16px] text-muted select-none"
                  >
                    {att.name}
                  </figcaption>
                ) : null}

                {onRemoveAttachment ? (
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={`移除附件 ${att.name}`}
                    onClick={event => {
                      event.stopPropagation();
                      onRemoveAttachment(att.id);
                    }}
                    className="composer-attachment-remove elves-focus-ring absolute -top-1.5 -right-1.5 max-[760px]:-top-[5px] max-[760px]:-right-[5px] z-[2] grid h-5 w-5 max-[760px]:h-[18px] max-[760px]:w-[18px] cursor-pointer place-items-center rounded-full border border-line bg-composer p-0 text-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Icon name="close" size={12} />
                  </button>
                ) : null}
              </figure>
            );
          })}
        </div>
      ) : null}

      {stagedDowngradeNote ? (
        <div
          role="status"
          data-role="staged-image-downgrade-note"
          className="attachment-support-note mb-2 flex items-center gap-1.5 text-[0.78571rem] leading-[1.5] text-warning-text"
        >
          <Icon name="info" size={12} className="shrink-0" />
          <span>{stagedDowngradeNote}</span>
        </div>
      ) : null}
    </div>
  );
}
