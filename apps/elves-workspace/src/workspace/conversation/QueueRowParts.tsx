import { Button, FileIcon, Icon } from "@elves/ui";
import { performAndroidHapticFeedback } from "../../../../../assets/harness/platform.js";
import type { ComposerAttachmentRef } from "./conversationCoreModel";
import { resolveAttachmentOriginalImageSrc } from "./localInputsBridge";
import type { QueuedEditRecoveryState } from "./transcriptFeaturesModel";

export type ExtendedQueuedEditRecoveryState = QueuedEditRecoveryState & {
  readonly supported?: boolean;
  readonly targetOnline?: boolean;
  readonly hasResult?: boolean;
};

const POINTER_DRAG_THRESHOLD_PX = 4;
const TOUCH_LONG_PRESS_MS = 240;
const TOUCH_CANCEL_DISTANCE_PX = 10;
const EDGE_SCROLL_ZONE_PX = 28;
const EDGE_SCROLL_STEP_PX = 8;

function sameQueueIdOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, idx) => id === right[idx]);
}

export interface QueuePointerEventLike {
  readonly pointerId: number;
  readonly pointerType?: string;
  readonly button?: number;
  readonly buttons?: number;
  readonly isPrimary?: boolean;
  readonly clientX: number;
  readonly clientY: number;
  readonly isTrusted?: boolean;
  readonly type?: string;
  readonly target?: unknown;
  preventDefault?: () => void;
}

export interface QueuePointerListLike {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  getBoundingClientRect: () => { readonly top: number; readonly bottom: number };
  querySelectorAll: (
    selector: string,
  ) => Iterable<{ readonly dataset?: { readonly messageId?: string }; getBoundingClientRect: () => { readonly top: number; readonly bottom: number } }>;
  setPointerCapture?: (pointerId: number) => void;
  hasPointerCapture?: (pointerId: number) => boolean;
  releasePointerCapture?: (pointerId: number) => void;
  addEventListener: (type: string, listener: (event: any) => void) => void;
  removeEventListener: (type: string, listener: (event: any) => void) => void;
}

export interface QueuePointerEventTargetLike {
  addEventListener: (type: string, listener: (event: any) => void, options?: { readonly passive?: boolean }) => void;
  removeEventListener: (type: string, listener: (event: any) => void) => void;
}

export interface QueuePointerDragControllerOptions {
  readonly pointerDragThresholdPx?: number;
  readonly touchLongPressMs?: number;
  readonly eventTarget?: QueuePointerEventTargetLike | null;
  readonly requestFrame?: (cb: () => void) => number;
  readonly cancelFrame?: (id: number) => void;
  readonly performHaptic?: (kind: string) => void;
  readonly onStateChange: (state: { readonly draggingId: string | null; readonly dragOverId: string | null }) => void;
  readonly onCommit: (sourceId: string, targetId: string, initialIds: readonly string[]) => void;
  readonly onCancelNotice: (message: string) => void;
}

// 按 6072e9be6 恢复（LP-0642 / LP-0645）：旧位置 assets/harness/features/queue/queue.js:236-351,862-870 & queue/state.js:216-246
// 承载队列指针拖拽排序：setPointerCapture/releasePointerCapture、lostpointercapture（buttons===0 提交）、
// 边缘 28px rAF 自动滚动、鼠标 4px / 触屏 240ms 长按（移动 >10px 取消）、Android 触感反馈，以及队列更新取消拖拽提示。
export function createQueuePointerDragController(options: QueuePointerDragControllerOptions) {
  const dragThresholdPx = options.pointerDragThresholdPx ?? POINTER_DRAG_THRESHOLD_PX;
  const touchLongPressMs = options.touchLongPressMs ?? TOUCH_LONG_PRESS_MS;
  const getTarget = () => options.eventTarget ?? (typeof document !== "undefined" ? document : null);
  const reqFrame =
    options.requestFrame ?? ((cb: () => void) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(cb) : Number(setTimeout(cb, 16))));
  const cancelFrameFn =
    options.cancelFrame ??
    ((id: number) => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
      else clearTimeout(id);
    });
  const haptic = options.performHaptic ?? ((kind: string) => performAndroidHapticFeedback(kind));

  interface ActiveDrag {
    readonly sourceId: string;
    readonly pointerId: number;
    readonly initialIds: readonly string[];
    readonly list: QueuePointerListLike | null;
    readonly userInitiated: boolean;
    readonly touch: boolean;
    readonly startX: number;
    readonly startY: number;
    y: number;
    engaged: boolean;
    currentOverId: string | null;
    timer: ReturnType<typeof setTimeout> | null;
    frame: number | null;
    readonly onMove: (ev: QueuePointerEventLike) => void;
    readonly onUp: (ev: QueuePointerEventLike) => void;
    readonly onCancel: (ev: QueuePointerEventLike) => void;
  }

  let active: ActiveDrag | null = null;

  const resolveTargetRowId = (list: QueuePointerListLike | null, clientY: number): string | null => {
    if (!list) return null;
    const rows = [...list.querySelectorAll("[data-role='queued-message-row']")];
    if (rows.length === 0) return null;
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) {
        return row.dataset?.messageId || null;
      }
    }
    return null;
  };

  const updateHoverTarget = (drag: ActiveDrag) => {
    const targetId = resolveTargetRowId(drag.list, drag.y);
    if (targetId && targetId !== drag.sourceId && targetId !== drag.currentOverId) {
      drag.currentOverId = targetId;
      options.onStateChange({ draggingId: drag.sourceId, dragOverId: targetId });
      if (drag.userInitiated) haptic("drag-tick");
    }
  };

  const scheduleEdgeScroll = (drag: ActiveDrag) => {
    if (active !== drag || !drag.engaged || drag.frame != null) return;
    const scroll = drag.list;
    if (!scroll || scroll.scrollHeight <= scroll.clientHeight) return;
    const rect = scroll.getBoundingClientRect();
    const direction = drag.y < rect.top + EDGE_SCROLL_ZONE_PX ? -1 : drag.y > rect.bottom - EDGE_SCROLL_ZONE_PX ? 1 : 0;
    if (!direction) return;
    drag.frame = reqFrame(() => {
      drag.frame = null;
      if (active !== drag) return;
      const before = scroll.scrollTop;
      scroll.scrollTop += direction * EDGE_SCROLL_STEP_PX;
      if (before !== scroll.scrollTop) {
        updateHoverTarget(drag);
        scheduleEdgeScroll(drag);
      }
    });
  };

  const finish = ({ commit = false, hapticEnd = false }: { readonly commit?: boolean; readonly hapticEnd?: boolean } = {}) => {
    const drag = active;
    if (!drag) return;
    active = null;
    if (drag.timer) {
      clearTimeout(drag.timer);
      drag.timer = null;
    }
    if (drag.frame != null) {
      cancelFrameFn(drag.frame);
      drag.frame = null;
    }
    const target = getTarget();
    target?.removeEventListener("pointermove", drag.onMove);
    target?.removeEventListener("pointerup", drag.onUp);
    target?.removeEventListener("pointercancel", drag.onCancel);
    drag.list?.removeEventListener("lostpointercapture", drag.onCancel);
    if (drag.list?.hasPointerCapture?.(drag.pointerId)) {
      try {
        drag.list.releasePointerCapture?.(drag.pointerId);
      } catch {}
    }
    options.onStateChange({ draggingId: null, dragOverId: null });
    if (commit && drag.engaged && drag.currentOverId && drag.currentOverId !== drag.sourceId) {
      options.onCommit(drag.sourceId, drag.currentOverId, drag.initialIds);
      if (hapticEnd && drag.userInitiated) haptic("drag-end");
    }
  };

  const start = (event: QueuePointerEventLike, sourceId: string, fromHandle: boolean, initialIds: readonly string[], list: QueuePointerListLike | null) => {
    const target = getTarget();
    if (!target || active) return;
    if (event.button !== undefined && event.button !== 0) return;
    if (event.isPrimary === false) return;
    const touch = (event.pointerType ?? "mouse") !== "mouse";
    if (touch && !fromHandle) return;
    event.preventDefault?.();

    const drag: ActiveDrag = {
      sourceId,
      pointerId: event.pointerId,
      initialIds: [...initialIds],
      list,
      userInitiated: event.isTrusted === true,
      touch,
      startX: event.clientX,
      startY: event.clientY,
      y: event.clientY,
      engaged: false,
      currentOverId: null,
      timer: null,
      frame: null,
      onMove: moveEvent => {
        if (active !== drag || moveEvent.pointerId !== drag.pointerId) return;
        const dist = Math.hypot(moveEvent.clientX - drag.startX, moveEvent.clientY - drag.startY);
        if (!drag.engaged) {
          if (drag.touch) {
            if (dist > TOUCH_CANCEL_DISTANCE_PX) finish({ commit: false });
            return;
          }
          if (dist < dragThresholdPx) return;
          activate();
        }
        if (!drag.engaged) return;
        moveEvent.preventDefault?.();
        drag.y = moveEvent.clientY;
        updateHoverTarget(drag);
        scheduleEdgeScroll(drag);
      },
      onUp: upEvent => {
        if (upEvent.pointerId === drag.pointerId) {
          finish({ commit: true, hapticEnd: upEvent.isTrusted === true });
        }
      },
      onCancel: cancelEvent => {
        if (cancelEvent.pointerId !== drag.pointerId || (cancelEvent.type === "lostpointercapture" && cancelEvent.target !== drag.list)) return;
        finish({ commit: cancelEvent.type === "lostpointercapture" && cancelEvent.buttons === 0 });
      },
    };

    const activate = () => {
      if (active !== drag || drag.engaged) return;
      drag.engaged = true;
      options.onStateChange({ draggingId: drag.sourceId, dragOverId: null });
      if (drag.userInitiated) haptic("drag-start");
    };

    active = drag;
    if (touch) drag.timer = setTimeout(activate, touchLongPressMs);
    target.addEventListener("pointermove", drag.onMove, { passive: false });
    target.addEventListener("pointerup", drag.onUp);
    target.addEventListener("pointercancel", drag.onCancel);
    list?.addEventListener("lostpointercapture", drag.onCancel);
    try {
      list?.setPointerCapture?.(event.pointerId);
    } catch {}
  };

  const handleItemsChanged = (nextIds: readonly string[]) => {
    if (!active) return;
    const changed = !sameQueueIdOrder(active.initialIds, nextIds);
    finish({ commit: false });
    if (changed) {
      options.onCancelNotice("队列已更新，拖动已取消，请重新调整顺序");
    }
  };

  return {
    start,
    finish,
    handleItemsChanged,
    isActive: () => active !== null,
  };
}

// 按 6072e9be6 恢复（LP-0647 / LP-0648）：旧位置 assets/harness/features/queue/queued-edit-recovery.js:112-238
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
  readonly recovery: ExtendedQueuedEditRecoveryState;
  readonly readOnly: boolean;
  readonly busy: boolean;
  readonly onCheck?: (editId: string) => void;
  readonly onCopyDraft?: (draftText: string) => void;
  readonly onResume?: (editId: string) => void;
  readonly onDismiss?: (editId: string) => void;
  readonly onManualUnlock?: (editId: string) => void;
}) {
  if (recovery.supported === false) {
    return (
      <div
        role="status"
        data-role="queued-edit-recovery-banner"
        data-edit-id={recovery.editId}
        className="queued-edit-recovery min-w-0 px-[10px] py-[8px] text-[0.85714rem] leading-[1.5] text-muted"
      >
        <span className="queued-edit-recovery-text">更新远程服务后可在此核对和结束待确认编辑。</span>
      </div>
    );
  }

  const targetOnline = recovery.targetOnline !== false;
  const hasResult =
    recovery.hasResult ??
    Boolean(
      recovery.operationPending !== undefined || recovery.editState !== undefined || recovery.canResume !== undefined || recovery.canDismiss !== undefined,
    );

  const statusText = recovery.error
    ? recovery.error
    : hasResult
      ? recovery.operationPending
        ? "本机仍在处理此次编辑，请稍后再次核对。"
        : recovery.editState === "committed" || recovery.editState === "canceled"
          ? "本机已完成编辑；若当前草稿与已完成操作不同，请保留草稿后核对。"
          : recovery.canDismiss
            ? "无法确认上次保存或恢复是否完成。请先核对会话和当前队列；需要保留的修改请先复制。"
            : "本机编辑仍可继续，请勿重复取出原消息。"
      : "";

  return (
    <div
      role="status"
      data-role="queued-edit-recovery-banner"
      data-edit-id={recovery.editId}
      className="queued-edit-recovery min-w-0 px-[10px] py-[8px] text-[0.85714rem] leading-[1.5] text-muted"
    >
      <div className="queued-edit-recovery-actions flex flex-wrap items-center gap-x-2 gap-y-1">
        {onCheck ? (
          <Button
            variant="text"
            size="sm"
            compact
            aria-label="只读取本机编辑状态，不会重新保存或恢复消息"
            disabled={!targetOnline || Boolean(recovery.loading)}
            onClick={() => onCheck(recovery.editId)}
          >
            {recovery.loading ? "核对中…" : "核对编辑状态"}
          </Button>
        ) : null}
        {recovery.draftText && onCopyDraft ? (
          <Button variant="text" size="sm" compact aria-label="复制本次编辑的文字，不会发送消息" onClick={() => onCopyDraft(recovery.draftText!)}>
            复制修改文字
          </Button>
        ) : null}
        {recovery.canResume && onResume ? (
          <Button
            variant="text"
            size="sm"
            compact
            aria-label="核对后继续本机保留的编辑，不会重发上次请求"
            disabled={!targetOnline || readOnly || busy || Boolean(recovery.loading)}
            onClick={() => onResume(recovery.editId)}
          >
            继续编辑
          </Button>
        ) : null}
        {recovery.canDismiss && onDismiss ? (
          <Button
            variant="text"
            size="sm"
            compact
            aria-label="核对后只结束编辑标记，不会修改队列或重发消息"
            disabled={!targetOnline || readOnly || busy || Boolean(recovery.loading)}
            onClick={() => onDismiss(recovery.editId)}
          >
            结束待确认编辑
          </Button>
        ) : null}
        {recovery.error && !hasResult && !recovery.loading && onManualUnlock ? (
          <Button
            variant="text"
            size="sm"
            compact
            aria-label="确认会话和队列状态后解除待确认队列编辑锁定"
            disabled={readOnly || busy}
            onClick={() => onManualUnlock(recovery.editId)}
          >
            已人工确认
          </Button>
        ) : null}
      </div>
      {statusText ? (
        <div className="queued-edit-recovery-text my-1 flex items-center gap-1.5 break-words whitespace-normal text-fg">
          <Icon name="alertTriangle" size={14} className="shrink-0 text-warning-text" />
          <span className="min-w-0">{statusText}</span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 队列单行双附件紧凑预览（Q-03，对齐 attachments.js:1443-1518 与 conversation.css:1211-1219）：
 * 用户要求（2026-12-04）：消息队列单行内须同时展示图片与文件/文件夹附件，不再因有图就隐藏文件，
 * 且多图/多文件给出紧凑 +N 数量提示、文件芯片直接显示首项名称，保持 20px 高度对齐单行队列不挤压操作按钮。（LP-0391 按 6072e9be6 恢复）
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
      : resolveAttachmentOriginalImageSrc(firstMedia)
    : "";
  const mediaNames = media.map(item => item.name).filter(Boolean);
  const imageTitle = media.length > 1 ? `共 ${media.length} 张图片${mediaNames.length ? `：${mediaNames.join("、")}` : ""}` : firstMedia?.name || "图片附件";
  const imageFallbackLabel =
    media.length > 1 ? `共 ${media.length} 张图片${mediaNames.length ? `：${mediaNames.join("、")}` : ""}` : `图片：${mediaNames[0] || "图片附件"}`;
  const fileNames = files.map(item => item.name).filter(Boolean);
  const fileTitle =
    files.length > 1
      ? `共 ${files.length} 个文件附件：${fileNames.join("、")}`
      : firstFile
        ? `${firstFile.kind === "folder" ? "文件夹" : "文件"}：${firstFile.name}`
        : "";

  return (
    <span
      data-role="queued-message-attachments"
      aria-label={`${media.length + files.length} 个附件`}
      className="queued-message-attachments inline-flex h-5 max-w-[50%] min-w-0 shrink items-center gap-1 overflow-hidden select-none"
    >
      {firstMedia ? (
        mediaThumb ? (
          <span className="queued-message-attachment-group inline-flex shrink-0 items-center gap-1">
            <img
              src={mediaThumb}
              alt={firstMedia.name}
              title={imageTitle}
              loading="lazy"
              decoding="async"
              draggable={false}
              className="queued-message-attachment block h-5 w-5 shrink-0 rounded-[4px] border border-line object-cover"
            />
            {media.length > 1 ? (
              <span
                title={imageTitle}
                aria-label={imageTitle}
                className="queued-message-attachment-count inline-flex h-5 shrink-0 items-center justify-center rounded-[4px] border border-line bg-[color-mix(in_srgb,var(--text)_5%,transparent)] px-1 text-[0.71429rem] leading-none tabular-nums text-muted"
              >
                +{media.length - 1}
              </span>
            ) : null}
          </span>
        ) : (
          // 兼容旧服务或暂未注册缩略图地址的降级场景：仍以图片图标芯片标明存在图片附件，避免队列行看起来无图。（LP-0391 按 6072e9be6 恢复）
          <span
            title={imageFallbackLabel}
            aria-label={imageFallbackLabel}
            className="queued-message-file-attachment queued-message-image-fallback inline-flex h-5 max-w-[160px] max-[760px]:max-w-[110px] min-w-0 shrink items-center gap-1 rounded-[4px] border border-line bg-[color-mix(in_srgb,var(--text)_5%,transparent)] pr-1.5 pl-1 text-[0.78571rem] leading-none text-muted"
          >
            <Icon name={firstMedia.kind === "video" ? "play" : "image"} size={12} className="shrink-0" />
            <span className="queued-message-file-name min-w-0 truncate text-fg">{mediaNames[0] || `${media.length} 张图片`}</span>
            {media.length > 1 ? (
              <span className="queued-message-file-count shrink-0 text-[0.71429rem] tabular-nums text-muted">+{media.length - 1}</span>
            ) : null}
          </span>
        )
      ) : null}

      {firstFile ? (
        <span
          title={fileTitle}
          aria-label={fileTitle}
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
