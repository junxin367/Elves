import { FileIcon, Icon, cn, copyImage } from "@elves/ui";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { resolveClipboardImageCandidates } from "../../engines/markdown/mediaActions";
import { useImageContextMenu } from "../media";
import { ComposerHoverTooltip } from "./ComposerToolbarMenus";
import { type AttachmentFetchFn, canInlineStagedImages, inlineStagedImages, resolveAttachmentTileSpec } from "./composerAttachments";
import type { ComposerAttachmentRef } from "./conversationCoreModel";
import {
  type ExtendedComposerAttachmentRef,
  buildStagedVideoUrl,
  isVideoFileName,
  resolveAttachmentOriginalImageSrc,
  resolveAttachmentThumbnailCandidates,
  resolveStagedVideoPosterCandidates,
} from "./localInputsBridge";
import { rememberDecodedAttachmentPreview } from "./sentMediaPreviewCache";

export interface ComposerAttachmentsBarProps {
  readonly attachments: readonly ComposerAttachmentRef[];
  readonly stagedDowngradeNote?: string;
  readonly disabled?: boolean;
  readonly locked?: boolean;
  readonly removableRemote?: boolean;
  readonly reading?: boolean;
  readonly allowStagedVideoPreview?: boolean;
  readonly onRemoveAttachment?: (attachmentId: string) => void;
  readonly onPreviewImage?: (attachment: ComposerAttachmentRef) => void;
  readonly onPreviewVideo?: (attachment: ComposerAttachmentRef) => void;
  readonly onCopyImageNotice?: (message: string, isError?: boolean) => void;
  readonly className?: string;
}

export interface StagedImageAutoInlineSyncInput {
  readonly targetKey: string;
  readonly version: number;
  readonly attachments: readonly ComposerAttachmentRef[];
  readonly unifiedStagedInputs: boolean;
  readonly allowDesktopImages: boolean;
  readonly canReadDesktopImages: boolean;
  readonly isDisabled: boolean;
  readonly editingLocked: boolean;
  readonly isReading?: boolean;
}

/**
 * 暂存图自动转内联受控状态机（LP-0114 C2-0204 / LP-0394 / LP-0485 / LP-0503）：
 * 同目标下仅因 setIsReading(true) 或回调引用更新引起重渲染时绝不中止在途 fetch；
 * 仅在切换会话目标、版本号推进、实例恢复暂存能力、附件清空或组件卸载时中止在途请求。
 */
export function createStagedImageAutoInlineRunner(callbacks: {
  readonly onNote: (note: string) => void;
  readonly onReadingChange: (reading: boolean) => void;
  readonly onRemoveAttachment?: (id: string) => void;
  readonly onAddAttachments?: (next: readonly ComposerAttachmentRef[], notice?: string) => void;
  readonly fetchImpl?: AttachmentFetchFn;
}) {
  let latestCallbacks = callbacks;
  let activeController: AbortController | null = null;
  let activeRunKey = "";
  let attemptedKey = "";
  let lastTargetKey = "";
  let lastVersion = -1;
  let lastNote = "";
  let disposed = false;

  const setNote = (next: string) => {
    if (lastNote === next) return;
    lastNote = next;
    latestCallbacks.onNote(next);
  };

  const abortInFlight = (clearReading: boolean) => {
    if (!activeController) return;
    const ctrl = activeController;
    activeController = null;
    activeRunKey = "";
    ctrl.abort();
    if (clearReading) latestCallbacks.onReadingChange(false);
  };

  return {
    updateCallbacks(next: typeof callbacks) {
      latestCallbacks = next;
    },
    sync(input: StagedImageAutoInlineSyncInput) {
      if (disposed) return;
      const targetChanged = lastTargetKey !== "" && (lastTargetKey !== input.targetKey || lastVersion !== input.version);
      if (targetChanged) {
        abortInFlight(true);
        attemptedKey = "";
        setNote("");
      }
      lastTargetKey = input.targetKey;
      lastVersion = input.version;

      const hasStaged = input.attachments.some(a => a.kind === "staged-image");
      if (!hasStaged || input.unifiedStagedInputs || input.allowDesktopImages) {
        abortInFlight(true);
        attemptedKey = "";
        setNote("");
        return;
      }
      const stagedIds = input.attachments
        .filter(a => a.kind === "staged-image")
        .map(a => a.id)
        .join(",");
      const sig = `${input.targetKey}:${input.version}:${stagedIds}`;
      if (activeController && activeRunKey === sig) {
        if (input.isDisabled || input.editingLocked || !input.canReadDesktopImages) {
          abortInFlight(true);
        }
        return;
      }
      const shouldRun = canInlineStagedImages({
        attachments: input.attachments,
        unifiedStagedInputs: input.unifiedStagedInputs,
        isDisabled: input.isDisabled,
        isLocked: input.editingLocked,
        isReading: Boolean(input.isReading || activeController),
        canStageImages: input.unifiedStagedInputs || input.allowDesktopImages,
        canReadDesktopImages: input.canReadDesktopImages,
        attemptedForVersion: attemptedKey === sig,
      });
      if (!shouldRun) return;

      abortInFlight(false);
      attemptedKey = sig;
      activeRunKey = sig;
      const controller = new AbortController();
      activeController = controller;
      const snapshotAttachments = input.attachments;
      const capturedTarget = input.targetKey;
      const capturedVersion = input.version;
      latestCallbacks.onReadingChange(true);
      void inlineStagedImages(snapshotAttachments, {
        signal: controller.signal,
        fetchImpl: latestCallbacks.fetchImpl,
        isCurrent: () =>
          !disposed && activeController === controller && !controller.signal.aborted && lastTargetKey === capturedTarget && lastVersion === capturedVersion,
      })
        .then(res => {
          if (disposed || activeController !== controller || res.aborted || lastTargetKey !== capturedTarget || lastVersion !== capturedVersion) {
            return;
          }
          setNote(res.note);
          if (res.changed && latestCallbacks.onRemoveAttachment && latestCallbacks.onAddAttachments) {
            for (let i = 0; i < snapshotAttachments.length; i += 1) {
              const prev = snapshotAttachments[i];
              const next = res.nextAttachments[i];
              if (prev && next && prev.kind === "staged-image" && next.kind === "image") {
                latestCallbacks.onRemoveAttachment(prev.id);
                latestCallbacks.onAddAttachments([next]);
              }
            }
          }
        })
        .finally(() => {
          if (activeController === controller) {
            activeController = null;
            activeRunKey = "";
            if (!disposed && lastTargetKey === capturedTarget && lastVersion === capturedVersion) {
              latestCallbacks.onReadingChange(false);
            }
          }
        });
    },
    dispose() {
      disposed = true;
      abortInFlight(false);
    },
  };
}

/** 按 6072e9be6 恢复（LP-0114 C2-0204 & LP-0394 & LP-0485 & LP-0503）：旧版无 unifiedStagedInputs 后端下，本机 Codex 暂存原图切至 Claude/AGY 时自动转内联并维护降级提示。 */
export function useStagedImageAutoInline(params: {
  readonly targetKey: string;
  readonly attachments: readonly ComposerAttachmentRef[];
  readonly unifiedStagedInputs: boolean;
  readonly allowDesktopImages: boolean;
  readonly canReadDesktopImages: boolean;
  readonly isDisabled: boolean;
  readonly editingLocked: boolean;
  readonly isReadingRef: RefObject<boolean>;
  readonly versionRef: RefObject<number>;
  readonly setIsReading: (next: boolean) => void;
  readonly onRemoveAttachment?: (id: string) => void;
  readonly onAddAttachments?: (next: readonly ComposerAttachmentRef[], notice?: string) => void;
}): string {
  const [downgradeNote, setDowngradeNote] = useState("");
  const runnerRef = useRef<ReturnType<typeof createStagedImageAutoInlineRunner> | null>(null);
  if (!runnerRef.current) {
    runnerRef.current = createStagedImageAutoInlineRunner({
      onNote: setDowngradeNote,
      onReadingChange: params.setIsReading,
      onRemoveAttachment: params.onRemoveAttachment,
      onAddAttachments: params.onAddAttachments,
    });
  }
  runnerRef.current.updateCallbacks({
    onNote: setDowngradeNote,
    onReadingChange: params.setIsReading,
    onRemoveAttachment: params.onRemoveAttachment,
    onAddAttachments: params.onAddAttachments,
  });

  useEffect(() => {
    runnerRef.current?.sync({
      targetKey: params.targetKey,
      version: params.versionRef.current,
      attachments: params.attachments,
      unifiedStagedInputs: params.unifiedStagedInputs,
      allowDesktopImages: params.allowDesktopImages,
      canReadDesktopImages: params.canReadDesktopImages,
      isDisabled: params.isDisabled,
      editingLocked: params.editingLocked,
      isReading: params.isReadingRef.current,
    });
  }, [
    params.allowDesktopImages,
    params.attachments,
    params.canReadDesktopImages,
    params.editingLocked,
    params.isDisabled,
    params.isReadingRef,
    params.targetKey,
    params.unifiedStagedInputs,
    params.versionRef,
  ]);

  useEffect(() => () => runnerRef.current?.dispose(), []);

  return downgradeNote;
}

/**
 * 按 6072e9be6 恢复（LP-0117）：旧位置 assets/harness/ui/clipboard.js:431-445 & attachments.js:1750。
 * 编辑区待发送图片右键「复制图片」优先复制完整原图（剥离 /thumbnail），并透传 resolveClipboardImageCandidates 多通道回退。
 */
export function copyComposerAttachmentImage(
  att: ComposerAttachmentRef,
  options: {
    readonly notify?: (message: string, isError?: boolean) => void;
    readonly copyImageImpl?: typeof copyImage;
  } = {},
) {
  const originalSrc = resolveAttachmentOriginalImageSrc(att);
  const copyFn = options.copyImageImpl ?? copyImage;
  return copyFn(
    { src: originalSrc },
    {
      notify: options.notify,
      resolveImageCandidates: resolveClipboardImageCandidates,
    },
  );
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
  const originalSrc = resolveAttachmentOriginalImageSrc(att);
  // 按 6072e9be6 恢复（LP-0390）：旧位置 assets/harness/attachments.js:889-919
  const thumbSpec = useMemo(() => resolveAttachmentThumbnailCandidates(originalSrc, att.mime || ""), [att.mime, originalSrc]);
  const [candidateIdx, setCandidateIdx] = useState(0);

  useEffect(() => {
    setCandidateIdx(0);
  }, [originalSrc, att.mime]);

  // 按 6072e9be6 恢复（LP-0814 / LP-0117）：旧位置 assets/harness/ui/media-menu.js:7-32 & attachments.js:1750
  // 输入区图片缩略图统一复用 useImageContextMenu，修复此前内层 stopPropagation 拦截 ContextMenu 弹出及缺失键盘聚焦/回焦的问题。
  const imageContextMenu = useImageContextMenu({
    ariaLabel: `图片 ${att.name} 右键菜单`,
    onCopyStatus: onCopyImageNotice ? res => onCopyImageNotice(res.message, !res.ok) : undefined,
  });

  const activeSrc = thumbSpec.candidates[candidateIdx] || "";
  const previewButton = (
    <button
      type="button"
      disabled={disabled || !onPreviewImage || !originalSrc}
      aria-label={`预览图片 ${att.name}`}
      onClick={() => onPreviewImage?.(att)}
      onContextMenu={
        originalSrc
          ? event => {
              const trigger = event.currentTarget;
              imageContextMenu.openForImage(event, () => ({ src: originalSrc }), trigger);
            }
          : undefined
      }
      className={cn(
        "composer-attachment-preview elves-focus-ring block h-20 w-20 max-[760px]:h-10 max-[760px]:w-10 rounded-[8px] border-0 bg-transparent p-0",
        originalSrc && onPreviewImage && !disabled ? "cursor-zoom-in" : "cursor-default",
      )}
    >
      {activeSrc ? (
        <img
          src={activeSrc}
          alt={att.name}
          crossOrigin={thumbSpec.crossOrigin ? "anonymous" : undefined}
          data-remote-media={thumbSpec.crossOrigin ? thumbSpec.originalSource : undefined}
          onLoad={event => {
            if (event.currentTarget.naturalWidth > 0) {
              rememberDecodedAttachmentPreview(originalSrc, activeSrc);
            }
          }}
          onError={() => {
            if (!thumbSpec.legacyDesktop && candidateIdx + 1 < thumbSpec.candidates.length) {
              setCandidateIdx(prev => prev + 1);
            }
          }}
          className="composer-attachment-image block h-full w-full rounded-[8px] border border-line object-cover"
        />
      ) : (
        <span className="composer-local-attachment-icon grid h-full w-full place-items-center rounded-[8px] border border-line bg-[color-mix(in_srgb,var(--text)_7%,var(--composer-bg,var(--side)))] text-muted">
          <Icon name="image" size={24} className="max-[760px]:h-5 max-[760px]:w-5" />
        </span>
      )}
    </button>
  );

  if (!originalSrc) return previewButton;

  return (
    <>
      {previewButton}
      {imageContextMenu.contextMenuNode}
    </>
  );
}

function VideoAttachmentTile({
  att,
  disabled,
  posterPath,
  onPreviewVideo,
}: {
  readonly att: ComposerAttachmentRef;
  readonly disabled: boolean;
  readonly posterPath: string;
  readonly onPreviewVideo?: (attachment: ComposerAttachmentRef) => void;
}) {
  const posterCandidates = useMemo(() => resolveStagedVideoPosterCandidates(posterPath), [posterPath]);
  const [candidateIdx, setCandidateIdx] = useState(0);
  const [posterFailed, setPosterFailed] = useState(false);

  useEffect(() => {
    setCandidateIdx(0);
    setPosterFailed(false);
  }, [posterPath]);

  const activePoster = !posterFailed ? posterCandidates[candidateIdx] || "" : "";
  const previewTitle = `预览视频 ${att.name}`;

  return (
    // 按 6072e9be6 恢复（LP-0835）：旧位置 assets/harness/ui/tooltip.js:5-160；编辑区视频附件改用主题化 300ms 提示层。
    <ComposerHoverTooltip content={previewTitle} className="block h-20 w-20 max-[760px]:h-10 max-[760px]:w-10">
      <button
        type="button"
        disabled={disabled || !onPreviewVideo}
        aria-label={previewTitle}
        aria-haspopup="dialog"
        title={previewTitle}
        onClick={() => onPreviewVideo?.(att)}
        className={cn(
          "composer-attachment-preview composer-video-preview-trigger elves-focus-ring relative block h-20 w-20 max-[760px]:h-10 max-[760px]:w-10 overflow-hidden rounded-[8px] border border-line bg-[color-mix(in_srgb,var(--text)_7%,var(--composer-bg,var(--side)))] p-0",
          onPreviewVideo && !disabled ? "cursor-pointer" : "cursor-default",
        )}
      >
        {activePoster ? (
          <img
            src={activePoster}
            alt={att.name}
            decoding="async"
            onError={() => {
              if (candidateIdx + 1 < posterCandidates.length) setCandidateIdx(prev => prev + 1);
              else setPosterFailed(true);
            }}
            className="composer-video-poster block h-full w-full object-cover"
          />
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
    </ComposerHoverTooltip>
  );
}

/**
 * 按 6072e9be6 恢复（LP-0120）：旧位置 assets/harness/features/composer/composer-dom.js:409-419。
 * 用户拍板（2026-12-08，方案 B）：图片/文件附件固定排在引用胶囊上方，提示行紧贴引用栏下方与正文上方。（LP-0120 按 6072e9be6 恢复）
 */
export function ComposerAttachmentNote({ note, className }: { readonly note?: string; readonly className?: string }) {
  if (!note) return null;
  return (
    <div
      role="status"
      data-role="staged-image-downgrade-note"
      className={cn("attachment-support-note mb-2 flex items-center gap-1.5 text-[0.78571rem] leading-[1.5] text-warning-text", className)}
    >
      <Icon name="info" size={12} className="shrink-0" />
      <span>{note}</span>
    </div>
  );
}

/**
 * 输入区统一附件预览流（C-04 + I-06 + V-03，对齐 6072e9be6 conversation.css:1220-1249 与 attachments.js）：
 * - 用户要求 PC 端编辑框上方附件（图片、视频、文件、文件夹）统一在单个 `.composer-attachments` 流内呈现 80×80px（gap 12px）；
 *   手机（<=760px）保持 40×40px 紧凑尺寸（gap 8px）；超 2 行后在列表内部滚动；
 * - 图片支持点击预览与 112px 紧凑右键菜单「复制图片」；视频仅在 capabilities.stagedVideoPreview 开启时拉取封面与播放预览；
 * - 文件/文件夹采用圆角 8px 图标方盒（彩色 FileIcon）+ 底部居中 `<figcaption>`；
 * - 移除 `×` 按钮外探在右上角 `-6px/-5px`（外层 `<figure>` 严禁 `overflow-hidden`），实心 `--composer-bg` 底色 + 边框。
 */
export function ComposerAttachmentsBar({
  attachments,
  stagedDowngradeNote = "",
  disabled = false,
  locked = false,
  removableRemote = false,
  reading = false,
  allowStagedVideoPreview = false,
  onRemoveAttachment,
  onPreviewImage,
  onPreviewVideo,
  onCopyImageNotice,
  className,
}: ComposerAttachmentsBarProps) {
  if (attachments.length === 0 && !stagedDowngradeNote) return null;

  return (
    <div data-role="composer-attachments-bar" className={cn("flex flex-col", (disabled || locked) && "attachments-locked", className)}>
      {attachments.length > 0 ? (
        <div
          data-role="composer-attachments-list"
          aria-label="待发送附件"
          className={cn(
            "composer-attachments mb-2 flex max-h-[calc(80px*2+64px)] flex-wrap gap-3 overflow-y-auto overscroll-contain pt-[6px] pr-[6px]",
            "max-[760px]:max-h-[calc(40px*2+64px)] max-[760px]:gap-2 max-[760px]:pt-[5px] max-[760px]:pr-[5px]",
          )}
        >
          {attachments.map(att => {
            const extAtt = att as ExtendedComposerAttachmentRef;
            const isImage = att.kind === "image" || att.kind === "staged-image";
            const stagedVideoUrl = att.staged && isVideoFileName(att.name) ? buildStagedVideoUrl(att, false) : null;
            const stagedPosterUrl = att.staged && isVideoFileName(att.name) ? buildStagedVideoUrl(att, true) : null;
            // 按 6072e9be6 恢复（LP-0524）：旧位置 assets/harness/attachments.js:1592,1697-1723
            // 已暂存视频仅当 capabilities.stagedVideoPreview === true 时请求 /video/poster 并展示播放角标，旧后端降级为普通文件图标
            const isPreviewableVideo = stagedVideoUrl ? allowStagedVideoPreview === true : att.kind === "video" && !att.staged;
            const isLocal = !isImage;
            const posterPath = isPreviewableVideo ? stagedPosterUrl || att.posterUrl || att.previewUrl || "" : "";
            const isRemoteImage = extAtt.isRemote === true && (extAtt.remoteKind === "remote" || isImage);
            // 按 6072e9be6 恢复（LP-0392）：旧位置 assets/harness/attachments.js:1677-1688,1799-1810
            const canRemove = Boolean(onRemoveAttachment) && (!locked || (removableRemote && isRemoteImage));
            const removeLabelKind = isImage ? "图片" : att.kind === "folder" ? "文件夹" : isPreviewableVideo ? "视频" : "文件";
            const stableKey = resolveAttachmentTileSpec(att).stableKey;

            return (
              <figure
                key={stableKey}
                data-role={isImage || isPreviewableVideo ? "composer-media-item" : "composer-file-capsule"}
                data-attachment-kind={isPreviewableVideo ? "video" : att.kind}
                className={cn(
                  "composer-attachment relative m-0 shrink-0 w-20 max-[760px]:w-10",
                  isLocal ? "composer-local-attachment min-h-[100px] max-[760px]:min-h-[60px]" : "h-20 max-[760px]:h-10",
                  isPreviewableVideo && "composer-video-attachment",
                  disabled && "opacity-70",
                )}
              >
                {isImage ? (
                  <ImageAttachmentTile att={att} disabled={disabled} onPreviewImage={onPreviewImage} onCopyImageNotice={onCopyImageNotice} />
                ) : isPreviewableVideo ? (
                  <VideoAttachmentTile att={att} disabled={disabled} posterPath={posterPath} onPreviewVideo={onPreviewVideo} />
                ) : (
                  <ComposerHoverTooltip
                    content={`${att.kind === "folder" ? "文件夹" : "文件"}：${att.name}`}
                    className="block h-20 w-20 max-[760px]:h-10 max-[760px]:w-10"
                  >
                    <div
                      title={`${att.kind === "folder" ? "文件夹" : "文件"}：${att.name}`}
                      aria-label={`${att.kind === "folder" ? "文件夹" : "文件"}：${att.name}`}
                      className="composer-attachment-preview composer-local-attachment-icon grid h-20 w-20 max-[760px]:h-10 max-[760px]:w-10 place-items-center rounded-[8px] border border-line bg-[color-mix(in_srgb,var(--text)_7%,var(--composer-bg,var(--side)))] text-muted"
                    >
                      <FileIcon path={att.path || att.name} folder={att.kind === "folder"} size={24} className="max-[760px]:h-5 max-[760px]:w-5" />
                    </div>
                  </ComposerHoverTooltip>
                )}

                {isLocal ? (
                  <ComposerHoverTooltip content={att.path || att.name} className="mt-1 block w-20 max-[760px]:w-10">
                    {/* 用户要求（2026-12-22）：待发送附件标题取消 "..." 省略号，改为 12px → 35% 尾部渐隐。 */}
                    <figcaption
                      title={att.path || att.name}
                      className="composer-attachment-caption block w-full overflow-hidden whitespace-nowrap text-center text-[0.71429rem] leading-[16px] text-muted select-none"
                    >
                      {att.name}
                    </figcaption>
                  </ComposerHoverTooltip>
                ) : null}

                {canRemove ? (
                  <ComposerHoverTooltip
                    content={`移除${removeLabelKind}`}
                    className="absolute -top-1.5 -right-1.5 max-[760px]:-top-[5px] max-[760px]:-right-[5px] z-[2]"
                  >
                    <button
                      type="button"
                      disabled={disabled || reading}
                      aria-label={`移除${removeLabelKind} ${att.name}`}
                      title={`移除${removeLabelKind}`}
                      onClick={event => {
                        event.stopPropagation();
                        if (disabled || reading || (locked && !(removableRemote && isRemoteImage))) return;
                        onRemoveAttachment?.(att.id);
                      }}
                      // 用户要求（2026-12-21）：去除附件移除按钮 hover 视觉变化，仅保留光标与焦点/禁用态。
                      className="composer-attachment-remove elves-focus-ring grid h-5 w-5 max-[760px]:h-[18px] max-[760px]:w-[18px] cursor-pointer place-items-center rounded-full border border-line bg-composer p-0 text-muted disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </ComposerHoverTooltip>
                ) : null}
              </figure>
            );
          })}
        </div>
      ) : null}

      <ComposerAttachmentNote note={stagedDowngradeNote} />
    </div>
  );
}
