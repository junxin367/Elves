import { Button, Icon, PopoverMenu, type PopoverMenuItem, Spinner, cn } from "@elves/ui";
import { type DragEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from "react";
import type { ComposerAttachmentRef, ConversationBackend } from "./conversationCoreModel";
import {
  type QueuedEditRecoveryState,
  type QueuedMessageItem,
  canReorderQueuedMessages,
  moveQueuedMessageByDelta,
  moveQueuedMessageByIndex,
} from "./transcriptFeaturesModel";

/** 队列展示项兼容扩展字段（向后兼容基础 QueuedMessageItem）。 */
export interface QueueExtendedFields {
  readonly action?: "compact" | "message";
  readonly manualPaused?: boolean;
  readonly paused?: boolean;
  readonly pausedReason?: string;
  readonly remoteDeliveryState?: "accepted" | "queued";
  readonly awaitingReceipt?: boolean;
  readonly pendingAction?: "steerQueued" | "pauseQueued" | "resumeQueued";
  readonly canSendNow?: boolean;
}

export type QueueDisplayItem = QueuedMessageItem & QueueExtendedFields;

export interface QueueSectionProps {
  readonly items: readonly QueueDisplayItem[];
  readonly backend?: ConversationBackend;
  readonly supportsRemoteQueue?: boolean;
  readonly active?: boolean;
  readonly compacting?: boolean;
  readonly waitingForForm?: boolean;
  readonly readOnly?: boolean;
  readonly busy?: boolean;
  readonly recovery?: QueuedEditRecoveryState | null;
  readonly onReorderQueued?: (nextOrderIds: readonly string[]) => void;
  readonly onEditQueued?: (item: QueueDisplayItem) => void;
  readonly onSteerQueued?: (item: QueueDisplayItem) => void;
  readonly onPauseQueued?: (item: QueueDisplayItem) => void;
  readonly onResumeQueued?: (item: QueueDisplayItem) => void;
  readonly onDeleteQueued?: (itemId: string) => void;
  readonly onCheckQueuedEdit?: (editId: string) => void;
  readonly onCopyRecoveryDraft?: (draftText: string) => void;
  readonly onResumeQueuedEdit?: (editId: string) => void;
  readonly onDismissQueuedEdit?: (editId: string) => void;
  readonly onManualUnlockQueuedEdit?: (editId: string) => void;
  readonly className?: string;
}

const POINTER_DRAG_THRESHOLD_PX = 4;
const TOUCH_LONG_PRESS_MS = 240;

function QueuedEditRecoveryBanner({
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
  // 用户明确要求移除“排队消息已在其他操作中完成”提示，不再为其写入冲突恢复记录。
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
      className="flex flex-col gap-1.5 rounded-[10px] border border-warning-text/35 bg-warning-text/10 px-3 py-2 text-[length:var(--control-font-size-sm,12px)] text-fg"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <Icon name="alertTriangle" size={14} className="shrink-0 text-warning-text" />
          <span className="min-w-0 break-words">{statusText}</span>
        </span>
        <div className="flex flex-wrap items-center gap-1">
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
    </div>
  );
}

/**
 * 队列单行双附件紧凑预览（对齐 attachments.js:1443）：
 * 用户要求（2026-12-04）：消息队列单行内须同时展示图片与文件/文件夹附件，不再因有图就隐藏文件，
 * 且多图/多文件给出紧凑 +N 数量提示、文件芯片直接显示首项名称，保持 20px 高度对齐单行队列不挤压操作按钮。
 */
function QueuedInlineAttachments({ attachments }: { readonly attachments?: readonly ComposerAttachmentRef[] }) {
  if (!attachments || attachments.length === 0) return null;
  const images = attachments.filter(att => att.kind === "image" || att.kind === "staged-image");
  const files = attachments.filter(att => att.kind !== "image" && att.kind !== "staged-image");
  if (images.length === 0 && files.length === 0) return null;

  const firstImage = images[0];
  const firstFile = files[0];

  return (
    <span data-role="queued-message-attachments" className="queued-message-attachments inline-flex h-5 shrink-0 items-center gap-1 select-none">
      {firstImage ? (
        <span className="inline-flex h-5 items-center gap-0.5 rounded-[5px] border border-line bg-side px-1 text-[11px] leading-none text-muted">
          {firstImage.previewUrl || firstImage.dataUrl ? (
            <img src={firstImage.previewUrl || firstImage.dataUrl} alt={firstImage.name} className="h-4 w-4 rounded-[3px] object-cover" />
          ) : (
            <Icon name="file" size={11} />
          )}
          {images.length > 1 ? <span className="tabular-nums">+{images.length - 1}</span> : null}
        </span>
      ) : null}

      {firstFile ? (
        <span
          aria-label={files.length > 1 ? `${firstFile.name} 等 ${files.length} 个文件` : firstFile.name}
          className="inline-flex h-5 max-w-[132px] items-center gap-1 rounded-[5px] border border-line bg-side px-1.5 text-[11px] leading-none text-fg-secondary"
        >
          <Icon name={firstFile.kind === "folder" ? "folder" : "file"} size={11} className="shrink-0 text-info" />
          <span className="truncate">{firstFile.name}</span>
          {files.length > 1 ? <span className="shrink-0 tabular-nums text-muted">+{files.length - 1}</span> : null}
        </span>
      ) : null}
    </span>
  );
}

interface QueuedMessageRowProps {
  readonly item: QueueDisplayItem;
  readonly index: number;
  readonly active: boolean;
  readonly compacting: boolean;
  readonly waitingForForm: boolean;
  readonly reorderAllowed: boolean;
  readonly readOnly: boolean;
  readonly busy: boolean;
  readonly isDragging: boolean;
  readonly isDragTarget: boolean;
  readonly onPointerDragStart: (event: ReactPointerEvent<HTMLElement>, itemId: string, fromHandle: boolean) => void;
  readonly onDragStart: (event: DragEvent<HTMLDivElement>) => void;
  readonly onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  readonly onDragLeave: () => void;
  readonly onDrop: (event: DragEvent<HTMLDivElement>) => void;
  readonly onDragEnd: () => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLElement>, allowPlainArrow: boolean) => void;
  readonly onSteerQueued?: (item: QueueDisplayItem) => void;
  readonly onPauseQueued?: (item: QueueDisplayItem) => void;
  readonly onResumeQueued?: (item: QueueDisplayItem) => void;
  readonly onEditQueued?: (item: QueueDisplayItem) => void;
  readonly onDeleteQueued?: (itemId: string) => void;
}

function QueuedMessageRow({
  item,
  index,
  active,
  compacting,
  waitingForForm,
  reorderAllowed,
  readOnly,
  busy,
  isDragging,
  isDragTarget,
  onPointerDragStart,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
  onKeyDown,
  onSteerQueued,
  onPauseQueued,
  onResumeQueued,
  onEditQueued,
  onDeleteQueued,
}: QueuedMessageRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);

  // 用户要求统一队列写操作确认（queue.js:556）：HTTP 已返回 pending 仍是正常等待，不能仅因结束同步请求就改成“待确认”；
  // 真实未知/核对中或原生 outcome-unknown 继续保留“待确认”恢复态，不显示假成功，也不允许重复提交。
  const compact = item.action === "compact";
  const accepted = item.status === "accepted" || item.remoteDeliveryState === "accepted";
  const awaitingReceipt = item.awaitingReceipt === true;
  const pendingAction = item.pendingAction;
  const steering = item.status === "steering" || pendingAction === "steerQueued";
  const pausing = pendingAction === "pauseQueued";
  const resuming = pendingAction === "resumeQueued";
  const pendingInFlight = steering || pausing || resuming;

  // 用户要求（queue.js:572）：
  // 1) 通过队列更多菜单手动暂停的单条消息，不论会话是否执行中均立即变为“重试”按钮，点击后调用 resumeQueued 恢复正常状态；
  // 2) 非手动的系统/重启/异常暂停沿用既有规则：仅空闲时显示“重试”（走 steerQueued），会话恢复执行后显示“引导”。
  const manualPaused = !accepted && !awaitingReceipt && !pendingInFlight && item.manualPaused === true;
  const retryable =
    manualPaused ||
    (!active && !accepted && !awaitingReceipt && !pendingInFlight && typeof item.pausedReason === "string" && item.pausedReason.trim().length > 0);
  const alreadyPaused =
    typeof item.paused === "boolean" ? item.paused : manualPaused || (typeof item.pausedReason === "string" && item.pausedReason.trim().length > 0);

  const primaryLabel = accepted
    ? "已发送"
    : steering
      ? compact
        ? "执行中"
        : "引导中"
      : pausing
        ? "暂停中"
        : resuming
          ? "恢复中"
          : awaitingReceipt
            ? "待确认"
            : retryable
              ? "重试"
              : compact
                ? active
                  ? "等待执行"
                  : "执行"
                : "引导";

  // 用户要求（queue.js:716,975）：压缩期间仅限制引导；编辑、删除、暂停/恢复及排序继续按各自的队列状态判断。
  // 排队压缩不能引导或打断正在执行的轮次；手动暂停后的“重试”仅恢复正常排队状态，执行中亦允许点击。
  // 用户要求普通消息不能被原生当成问答答案；表单等待期间仍可编辑、删除和排序队列。
  const primaryDisabled =
    readOnly ||
    busy ||
    accepted ||
    awaitingReceipt ||
    pendingInFlight ||
    item.canSteer === false ||
    item.canSendNow === false ||
    (!manualPaused && (waitingForForm || compacting || (compact && active)));

  const primaryTitle = retryable
    ? item.pausedReason || "已暂停自动发送，点击重试恢复"
    : waitingForForm && !manualPaused
      ? "请先回答或取消当前问题表单"
      : undefined;

  const topQuotesCount = item.quotes?.length ?? 0;
  const previewText = (item.displayPrompt || item.prompt || "").trim() || (topQuotesCount > 0 ? `含 ${topQuotesCount} 处引用` : "[附件消息]");

  // 用户要求消息队列菜单使用“暂停消息”“删除消息”，操作仍作用于当前单条消息；
  // 用户要求在“消息队列更多”菜单删除项上方提供单条暂停功能；已暂停、待确认或不可操作的消息不再重复暂停；
  // 排队消息取回：用户要求取回排队消息后直接作为当前端的普通草稿，不做编辑态限制也不跨端自动拉回（queued-edit.js:1）。
  const menuItems: PopoverMenuItem[] = [
    ...(!compact && onEditQueued
      ? [
          {
            id: "edit",
            label: "编辑消息",
            icon: <Icon name="edit" size={13} />,
            disabled: readOnly || busy || accepted || awaitingReceipt || pendingInFlight || item.canEdit === false,
            onSelect: () => onEditQueued(item),
          },
        ]
      : []),
    ...(!accepted && onPauseQueued
      ? [
          {
            id: "pause",
            label: "暂停消息",
            icon: <Icon name="pause" size={13} />,
            disabled: readOnly || busy || alreadyPaused || awaitingReceipt || pendingInFlight || item.canSendNow === false,
            onSelect: () => onPauseQueued(item),
          },
        ]
      : []),
    ...(onDeleteQueued
      ? [
          {
            id: "remove",
            label: accepted ? "移除已发送记录" : "删除消息",
            icon: <Icon name="trash" size={13} />,
            danger: true,
            disabled: readOnly || busy || pendingInFlight || item.canDelete === false,
            onSelect: () => onDeleteQueued(item.id),
          },
        ]
      : []),
  ];

  const handlePrimaryClick = () => {
    if (primaryDisabled) return;
    // 用户要求桌面、网页、Android 引导均记录点击到正文/队列渲染，不再依赖仅 Android 保存的 remote.steer（queue.js:990）。
    if (manualPaused) {
      if (onResumeQueued) onResumeQueued(item);
      else onSteerQueued?.(item);
      return;
    }
    onSteerQueued?.(item);
  };

  return (
    <div
      role="listitem"
      data-role="queued-message-row"
      data-message-id={item.id}
      data-reorderable={reorderAllowed ? "true" : "false"}
      draggable={reorderAllowed}
      onPointerDown={event => {
        if (!reorderAllowed || event.pointerType !== "mouse") return;
        const target = event.target as HTMLElement | null;
        if (target?.closest("button,a,input,textarea,select")) return;
        onPointerDragStart(event, item.id, false);
      }}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      onKeyDown={event => onKeyDown(event, false)}
      onContextMenu={event => {
        if (readOnly || menuItems.length === 0) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest(".queued-drag-handle")) return;
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(true);
      }}
      className={cn(
        "queued-message flex items-center gap-1.5 rounded-[8px] border border-line/80 bg-composer px-2 py-1 text-[length:var(--control-font-size-sm,12px)]",
        isDragging && "opacity-50",
        isDragTarget && "border-accent-solid bg-accent-solid/10",
      )}
    >
      {!readOnly ? (
        <button
          type="button"
          data-role="queued-drag-handle"
          aria-label={`拖动或按上下方向键调整第 ${index + 1} 条排队消息顺序`}
          aria-keyshortcuts="ArrowUp ArrowDown"
          title="拖动消息或左侧手柄排序；手机请长按手柄，也可使用上下方向键"
          disabled={!reorderAllowed}
          onPointerDown={event => {
            if (reorderAllowed) onPointerDragStart(event, item.id, true);
          }}
          onKeyDown={event => onKeyDown(event, true)}
          onContextMenu={event => {
            event.preventDefault();
            event.stopPropagation();
          }}
          className="queued-drag-handle elves-focus-ring inline-grid h-6 w-5 shrink-0 cursor-grab place-items-center rounded-[4px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg active:cursor-grabbing disabled:cursor-default disabled:opacity-35"
        >
          <Icon name="menu" size={12} />
        </button>
      ) : null}

      <QueuedInlineAttachments attachments={item.attachments} />

      {topQuotesCount > 0 ? (
        <span
          data-role="queued-quote-badge"
          className="queued-quote-badge inline-flex h-5 shrink-0 items-center gap-1 rounded-[5px] border border-line bg-side px-1.5 text-[11px] leading-none text-muted select-none"
        >
          <Icon name="quote" size={10} />
          <span>{topQuotesCount} 处引用</span>
        </span>
      ) : null}

      <p className="m-0 min-w-0 flex-1 truncate text-fg">{previewText}</p>

      <div className="flex shrink-0 items-center gap-1">
        {(onSteerQueued || onResumeQueued) && !readOnly ? (
          <button
            type="button"
            data-role="queued-steer-btn"
            data-action={manualPaused ? "resume" : retryable ? "retry" : compact ? "compact" : "steer"}
            disabled={primaryDisabled}
            title={primaryTitle}
            aria-label={primaryLabel}
            onClick={handlePrimaryClick}
            className="queued-steer-button elves-focus-ring inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] border border-line bg-transparent px-1.5 text-[length:var(--menu-description-font-size,11px)] text-fg-secondary hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
          >
            {pendingInFlight ? <Spinner size={11} data-icon="sessionActive" /> : <Icon name={retryable ? "refresh" : compact ? "eraser" : "send"} size={11} />}
            <span>{primaryLabel}</span>
          </button>
        ) : null}

        {menuItems.length > 0 && !readOnly ? (
          <PopoverMenu
            open={menuOpen}
            onOpenChange={setMenuOpen}
            items={menuItems}
            side="top"
            align="end"
            menuWidth={112}
            popupAutoWidth
            trigger={
              <button
                type="button"
                data-role="queued-more-btn"
                aria-label="排队消息操作"
                disabled={busy}
                className="queued-menu-button elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Icon name="moreHorizontal" size={13} />
              </button>
            }
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * 主/侧边同构排队消息区（对齐 features/queue/queue.js:524,745、queued-edit.js:524,529 与 session-aux-controller.js:237）：
 * - 用户要求（2026-12-08）：侧边会话与主会话完全共用同一套排队消息渲染、拖拽/键盘排序、按钮（引导/重试/恢复）与 ⋯ 更多菜单，不显示多余的排队数量头，且按 pane 隔离操作与排队编辑状态；
 * - 用户要求（2026-12-09）：不再存在服务端排队编辑事务，也不再跨端自动把未提交排队编辑拉回输入框；
 *   点击排队消息“编辑消息”或空输入框按 ↑，直接将排队消息从队列取出并写入当前端普通草稿，不再受旧编辑事务身份或编辑栈上限限制，改完或切模型/权限后直接走普通发送（空闲直发、执行中继续排队）；
 * - 支持鼠标 4px 拖动、触屏长按 240ms 指针拖拽、HTML5 拖拽以及方向键 / `Alt+↑/↓` 键盘重排；
 * - 断线或刷新后存在未决队列编辑时渲染「排队编辑恢复条」（已移除旧 queue-edit-ended 文案）。
 */
export function QueueSection({
  items,
  backend = "codex",
  supportsRemoteQueue = true,
  active = true,
  compacting = false,
  waitingForForm = false,
  readOnly = false,
  busy = false,
  recovery = null,
  onReorderQueued,
  onEditQueued,
  onSteerQueued,
  onPauseQueued,
  onResumeQueued,
  onDeleteQueued,
  onCheckQueuedEdit,
  onCopyRecoveryDraft,
  onResumeQueuedEdit,
  onDismissQueuedEdit,
  onManualUnlockQueuedEdit,
  className,
}: QueueSectionProps) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pointerCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      pointerCleanupRef.current?.();
    };
  }, []);

  const showRecovery = Boolean(recovery && recovery.editState !== "committed" && recovery.editState !== "canceled");
  if (items.length === 0 && !showRecovery) return null;

  const reorderAllowed = Boolean(onReorderQueued) && canReorderQueuedMessages(items, { readOnly, busy, backend, supportsRemoteQueue });

  const commitReorder = (nextItems: readonly QueueDisplayItem[]) => {
    onReorderQueued?.(nextItems.map(item => item.id));
  };

  const handlePointerDragStart = (event: ReactPointerEvent<HTMLElement>, sourceId: string, fromHandle: boolean) => {
    if (!reorderAllowed || typeof window === "undefined") return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (event.pointerType === "touch" && !fromHandle) return;
    pointerCleanupRef.current?.();

    const startX = event.clientX;
    const startY = event.clientY;
    const pointerId = event.pointerId;
    let engaged = false;
    let currentOverId: string | null = null;
    let touchTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (touchTimer) {
        clearTimeout(touchTimer);
        touchTimer = null;
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onCancel);
      pointerCleanupRef.current = null;
    };

    const resolveTargetRowId = (clientY: number): string | null => {
      const rows = listRef.current?.querySelectorAll<HTMLElement>("[data-role='queued-message-row']");
      if (!rows || rows.length === 0) return null;
      for (const row of rows) {
        const rect = row.getBoundingClientRect();
        if (clientY >= rect.top && clientY <= rect.bottom) {
          return row.dataset.messageId || null;
        }
      }
      return null;
    };

    const engage = () => {
      if (engaged) return;
      engaged = true;
      setDraggingId(sourceId);
    };

    if (event.pointerType === "touch") {
      touchTimer = setTimeout(engage, TOUCH_LONG_PRESS_MS);
    }

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      const dist = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);
      if (!engaged) {
        if (event.pointerType === "touch") {
          if (dist > 10) cleanup();
          return;
        }
        if (dist < POINTER_DRAG_THRESHOLD_PX) return;
        engage();
      }
      const targetId = resolveTargetRowId(moveEvent.clientY);
      if (targetId && targetId !== sourceId) {
        currentOverId = targetId;
        setDragOverId(targetId);
      }
    };

    const onEnd = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      cleanup();
      if (engaged && currentOverId && currentOverId !== sourceId) {
        const fromIndex = items.findIndex(item => item.id === sourceId);
        const toIndex = items.findIndex(item => item.id === currentOverId);
        if (fromIndex >= 0 && toIndex >= 0) {
          commitReorder(moveQueuedMessageByIndex(items, fromIndex, toIndex));
        }
      }
      setDraggingId(null);
      setDragOverId(null);
    };

    const onCancel = () => {
      cleanup();
      setDraggingId(null);
      setDragOverId(null);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onCancel);
    pointerCleanupRef.current = cleanup;
  };

  const handleDragStart = (event: DragEvent<HTMLDivElement>, id: string) => {
    if (!reorderAllowed) return;
    setDraggingId(id);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", id);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>, targetId: string) => {
    if (!reorderAllowed || !draggingId || draggingId === targetId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDragOverId(targetId);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>, targetId: string) => {
    event.preventDefault();
    const sourceId = draggingId || event.dataTransfer.getData("text/plain");
    setDraggingId(null);
    setDragOverId(null);
    if (!reorderAllowed || !sourceId || sourceId === targetId) return;
    const fromIndex = items.findIndex(item => item.id === sourceId);
    const toIndex = items.findIndex(item => item.id === targetId);
    if (fromIndex < 0 || toIndex < 0) return;
    commitReorder(moveQueuedMessageByIndex(items, fromIndex, toIndex));
  };

  const handleRowKeyDown = (event: KeyboardEvent<HTMLElement>, item: QueueDisplayItem, allowPlainArrow: boolean) => {
    if (!reorderAllowed) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    if (!allowPlainArrow && !event.altKey) return;
    event.preventDefault();
    const moved = moveQueuedMessageByDelta(items, item.id, event.key === "ArrowUp" ? -1 : 1);
    if (moved.changed) {
      commitReorder(moved.items);
    }
  };

  const acceptedCount = items.filter(item => item.status === "accepted" || item.remoteDeliveryState === "accepted").length;
  const sectionAriaLabel =
    `${supportsRemoteQueue ? "远程待发送队列" : "原生消息队列"}，${items.length - acceptedCount} 条待执行` +
    (acceptedCount > 0 ? `，${acceptedCount} 条已发送待同步` : "");

  return (
    <section data-role="queue-section" aria-label={sectionAriaLabel} className={cn("flex w-full min-w-0 flex-col gap-1.5", className)}>
      {showRecovery && recovery ? (
        <QueuedEditRecoveryBanner
          recovery={recovery}
          readOnly={readOnly}
          busy={busy}
          onCheck={onCheckQueuedEdit}
          onCopyDraft={onCopyRecoveryDraft}
          onResume={onResumeQueuedEdit}
          onDismiss={onDismissQueuedEdit}
          onManualUnlock={onManualUnlockQueuedEdit}
        />
      ) : null}

      {items.length > 0 ? (
        <div
          ref={listRef}
          role="list"
          data-role="queued-messages-list"
          className="queued-messages flex max-h-[180px] flex-col gap-1 overflow-y-auto rounded-[12px] border border-line bg-side/70 p-1.5 text-fg"
        >
          {items.map((item, idx) => (
            <QueuedMessageRow
              key={item.id}
              item={item}
              index={idx}
              active={active}
              compacting={compacting}
              waitingForForm={waitingForForm}
              reorderAllowed={reorderAllowed}
              readOnly={readOnly}
              busy={busy}
              isDragging={draggingId === item.id}
              isDragTarget={dragOverId === item.id && draggingId !== item.id}
              onPointerDragStart={handlePointerDragStart}
              onDragStart={event => handleDragStart(event, item.id)}
              onDragOver={event => handleDragOver(event, item.id)}
              onDragLeave={() => {
                if (dragOverId === item.id) setDragOverId(null);
              }}
              onDrop={event => handleDrop(event, item.id)}
              onDragEnd={() => {
                setDraggingId(null);
                setDragOverId(null);
              }}
              onKeyDown={(event, allowPlainArrow) => handleRowKeyDown(event, item, allowPlainArrow)}
              onSteerQueued={onSteerQueued}
              onPauseQueued={onPauseQueued}
              onResumeQueued={onResumeQueued}
              onEditQueued={onEditQueued}
              onDeleteQueued={onDeleteQueued}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}
