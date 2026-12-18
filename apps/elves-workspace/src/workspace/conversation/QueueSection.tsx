import { ContextMenu, type ContextMenuItem, type ContextMenuPoint, Icon, PopoverMenu, type PopoverMenuItem, Spinner, cn } from "@elves/ui";
import { type DragEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from "react";
import { QueuedEditRecoveryBanner, QueuedInlineAttachments } from "./QueueRowParts";
import type { ConversationBackend } from "./conversationCoreModel";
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
  /** Claude 非 remoteQueue 会话是否开放第 0 行「立即执行全部」 */
  readonly supportsQueueSendNow?: boolean;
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

interface QueuedMessageRowProps {
  readonly item: QueueDisplayItem;
  readonly index: number;
  readonly backend: ConversationBackend;
  readonly supportsRemoteQueue: boolean;
  readonly supportsQueueSendNow: boolean;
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

function resolveQueuedRowPresentation(params: {
  readonly item: QueueDisplayItem;
  readonly index: number;
  readonly backend: ConversationBackend;
  readonly supportsRemoteQueue: boolean;
  readonly supportsQueueSendNow: boolean;
  readonly active: boolean;
  readonly compacting: boolean;
  readonly waitingForForm: boolean;
  readonly readOnly: boolean;
  readonly busy: boolean;
  readonly onPauseQueued?: (item: QueueDisplayItem) => void;
  readonly onResumeQueued?: (item: QueueDisplayItem) => void;
  readonly onEditQueued?: (item: QueueDisplayItem) => void;
  readonly onDeleteQueued?: (itemId: string) => void;
}) {
  const { item, index, backend, supportsRemoteQueue, supportsQueueSendNow, active, compacting, waitingForForm, readOnly, busy } = params;
  const compact = item.action === "compact";
  const accepted = item.status === "accepted" || item.remoteDeliveryState === "accepted";
  const awaitingReceipt = item.awaitingReceipt === true;
  const pendingAction = item.pendingAction;
  const steering = item.status === "steering" || pendingAction === "steerQueued";
  const pausing = pendingAction === "pauseQueued";
  const resuming = pendingAction === "resumeQueued";
  const pendingInFlight = steering || pausing || resuming;

  // 用户要求（queue.js:572）：手动暂停单条消息不论是否执行中均变为“重试”并调 resumeQueued；非手动暂停空闲时显示“重试”。
  const manualPaused = !accepted && !awaitingReceipt && !pendingInFlight && item.manualPaused === true;
  const retryable =
    manualPaused ||
    (!active && !accepted && !awaitingReceipt && !pendingInFlight && typeof item.pausedReason === "string" && item.pausedReason.trim().length > 0);
  const alreadyPaused =
    typeof item.paused === "boolean" ? item.paused : manualPaused || (typeof item.pausedReason === "string" && item.pausedReason.trim().length > 0);

  const isClaudeNativeOnly = backend === "claude" && !supportsRemoteQueue;
  const showClaudeSendAll = isClaudeNativeOnly && supportsQueueSendNow && index === 0 && !readOnly;
  const showPerRowControls = !readOnly && !isClaudeNativeOnly;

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
  const previewText = (item.displayPrompt || item.prompt || "").trim() || (topQuotesCount > 0 ? `含 ${topQuotesCount} 处引用` : "待执行消息");

  // 菜单项：保留「暂停消息」（未暂停时暂停，已手动暂停且有恢复回调时显示「恢复发送」）与「删除消息 / 移除已发送记录」
  const pauseOrResumeItem: PopoverMenuItem | null =
    !accepted && (params.onPauseQueued || (manualPaused && params.onResumeQueued))
      ? manualPaused && params.onResumeQueued
        ? {
            id: "resume",
            label: "恢复发送",
            icon: <Icon name="play" size={14} />,
            disabled: readOnly || busy || awaitingReceipt || pendingInFlight,
            onSelect: () => params.onResumeQueued?.(item),
          }
        : {
            id: "pause",
            label: "暂停消息",
            icon: <Icon name="pauseMenu" size={14} />,
            disabled: readOnly || busy || alreadyPaused || awaitingReceipt || pendingInFlight || item.canSendNow === false || !params.onPauseQueued,
            onSelect: () => params.onPauseQueued?.(item),
          }
      : null;

  const menuItems: PopoverMenuItem[] = [
    ...(!compact && params.onEditQueued
      ? [
          {
            id: "edit",
            label: "编辑消息",
            icon: <Icon name="edit" size={14} />,
            disabled: readOnly || busy || accepted || awaitingReceipt || pendingInFlight || item.canEdit === false,
            onSelect: () => params.onEditQueued?.(item),
          },
        ]
      : []),
    ...(pauseOrResumeItem ? [pauseOrResumeItem] : []),
    ...(params.onDeleteQueued
      ? [
          {
            id: "remove",
            label: accepted ? "移除已发送记录" : "删除消息",
            icon: <Icon name="trash" size={14} />,
            danger: true,
            disabled: readOnly || busy || pendingInFlight || item.canDelete === false,
            onSelect: () => params.onDeleteQueued?.(item.id),
          },
        ]
      : []),
  ];

  const contextMenuItems: ContextMenuItem[] = menuItems.map(entry => ({
    id: entry.id,
    label: entry.label,
    icon: entry.icon,
    danger: entry.danger,
    disabled: entry.disabled,
    onSelect: entry.onSelect,
  }));

  return {
    compact,
    accepted,
    awaitingReceipt,
    pendingInFlight,
    manualPaused,
    retryable,
    alreadyPaused,
    isClaudeNativeOnly,
    showClaudeSendAll,
    showPerRowControls,
    primaryLabel,
    primaryDisabled,
    primaryTitle,
    topQuotesCount,
    previewText,
    menuItems,
    contextMenuItems,
  };
}

function QueuedMessageRow({
  item,
  index,
  backend,
  supportsRemoteQueue,
  supportsQueueSendNow,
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
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [contextPoint, setContextPoint] = useState<ContextMenuPoint | null>(null);

  const {
    compact,
    accepted,
    awaitingReceipt,
    pendingInFlight,
    manualPaused,
    retryable,
    alreadyPaused,
    isClaudeNativeOnly,
    showClaudeSendAll,
    showPerRowControls,
    primaryLabel,
    primaryDisabled,
    primaryTitle,
    topQuotesCount,
    previewText,
    menuItems,
    contextMenuItems,
  } = resolveQueuedRowPresentation({
    item,
    index,
    backend,
    supportsRemoteQueue,
    supportsQueueSendNow,
    active,
    compacting,
    waitingForForm,
    readOnly,
    busy,
    onPauseQueued,
    onResumeQueued,
    onEditQueued,
    onDeleteQueued,
  });

  const handlePrimaryClick = () => {
    if (primaryDisabled) return;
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
      data-paused={alreadyPaused ? "true" : undefined}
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
        if (readOnly || isClaudeNativeOnly || (backend === "claude" && accepted) || contextMenuItems.length === 0) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest(".queued-drag-handle")) return;
        event.preventDefault();
        event.stopPropagation();
        setMoreMenuOpen(false);
        setContextPoint({ x: event.clientX, y: event.clientY });
      }}
      className={cn(
        "queued-message flex h-[34px] min-h-[34px] max-[760px]:h-[36px] max-[760px]:min-h-[36px] min-w-0 items-center gap-2 pr-[7px] pl-[10px]",
        "[&+.queued-message]:shadow-[inset_0_1px_var(--line)]",
        reorderAllowed && "cursor-grab",
        alreadyPaused && "bg-[color-mix(in_srgb,var(--warning)_6%,transparent)]",
        isDragging && "queued-dragging relative z-[1] bg-hover opacity-65 shadow-[inset_0_0_0_1px_var(--line)]",
        isDragTarget && "bg-accent-solid/10 shadow-[inset_0_2px_0_var(--accent-solid)]",
      )}
    >
      {!readOnly && !isClaudeNativeOnly ? (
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
          className="queued-message-icon queued-drag-handle elves-focus-ring -mx-[6px] grid h-7 w-7 shrink-0 cursor-grab touch-none place-items-center rounded-[6px] border-0 bg-transparent p-1.5 text-muted select-none hover:text-fg active:cursor-grabbing disabled:cursor-default disabled:opacity-40"
        >
          <Icon name="queue" size={16} />
        </button>
      ) : null}

      <QueuedInlineAttachments attachments={item.attachments} />

      {topQuotesCount > 0 ? (
        <span
          data-role="queued-quote-badge"
          className="queued-quote-badge inline-flex shrink-0 items-center gap-1 rounded-full border border-line bg-[color-mix(in_srgb,var(--text)_5%,transparent)] px-[7px] py-[1px] text-[length:var(--control-font-size-sm,12px)] leading-[1.4] whitespace-nowrap text-muted select-none"
        >
          <Icon name="quote" size={12} className="shrink-0" />
          <span>{topQuotesCount} 处引用</span>
        </span>
      ) : null}

      <p className={cn("queued-message-text m-0 min-w-0 flex-1 truncate text-[1rem] leading-[1.4] text-muted", alreadyPaused && "opacity-80")}>{previewText}</p>

      {showClaudeSendAll ? (
        <button
          type="button"
          data-role="queued-send-all-btn"
          title="停止当前回复并执行全部排队消息，保留原版 CLI 未发送草稿"
          disabled={!active || readOnly || busy || compacting || awaitingReceipt || accepted}
          onClick={() => onSteerQueued?.(item)}
          className="queued-steer-button elves-focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] border-0 bg-transparent px-[7px] text-[length:var(--control-font-size-sm,12px)] text-muted hover:enabled:bg-hover hover:enabled:text-fg disabled:cursor-not-allowed disabled:opacity-45"
        >
          <Icon name="play" size={14} />
          <span>立即执行全部</span>
        </button>
      ) : null}

      {showPerRowControls ? (
        <div className="flex shrink-0 items-center gap-0.5">
          {onSteerQueued || onResumeQueued ? (
            <button
              type="button"
              data-role="queued-steer-btn"
              data-action={manualPaused ? "resume" : retryable ? "retry" : compact ? "compact" : "steer"}
              disabled={primaryDisabled}
              title={primaryTitle}
              aria-label={primaryLabel}
              onClick={handlePrimaryClick}
              className={cn(
                "queued-steer-button elves-focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] border-0 bg-transparent px-[7px] text-[length:var(--control-font-size-sm,12px)] hover:enabled:bg-hover hover:enabled:text-fg disabled:cursor-not-allowed disabled:opacity-45",
                manualPaused ? "text-warning-text" : "text-muted",
              )}
            >
              {pendingInFlight ? (
                <Spinner size={12} data-icon="sessionActive" />
              ) : (
                <Icon name={retryable ? "retry" : compact ? "compactContext" : "steer"} size={14} />
              )}
              <span>{primaryLabel}</span>
            </button>
          ) : null}

          {menuItems.length > 0 && !(backend === "claude" && accepted) ? (
            <PopoverMenu
              open={moreMenuOpen}
              onOpenChange={setMoreMenuOpen}
              items={menuItems}
              side="top"
              menuWidth={112}
              popupAutoWidth
              trigger={
                <button
                  type="button"
                  data-role="queued-more-btn"
                  aria-label="排队消息操作"
                  disabled={busy}
                  // 用户要求（2026-12-18，对齐 6072e9be6 tokens.css:142 & conversation.css:1269）：排队行「…」纯图标按钮悬停保持透明无灰底，仅提亮前景并按压降透。
                  className="queued-menu-button elves-focus-ring inline-grid h-7 w-7 max-[760px]:h-8 max-[760px]:w-8 shrink-0 cursor-pointer place-items-center rounded-[7px] border-0 bg-transparent p-0 text-muted hover:enabled:text-fg active:enabled:opacity-65 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Icon name="moreHorizontal" size={16} />
                </button>
              }
            />
          ) : null}
        </div>
      ) : null}

      {/* Q-05：整行右键在鼠标 (clientX, clientY) 就地弹出 3 项菜单 */}
      {contextPoint ? (
        <ContextMenu
          open
          anchorPoint={contextPoint}
          onOpenChange={open => {
            if (!open) setContextPoint(null);
          }}
          items={contextMenuItems}
          minWidth={112}
          ariaLabel="排队消息右键菜单"
        />
      ) : null}
    </div>
  );
}

/**
 * 主/侧边同构排队消息区（Q-01 ~ Q-05，对齐 6072e9be6 features/queue/queue.js 与 conversation.css:1203-1276）：
 * - Q-01：去双层套盒卡片与行号/折叠头，由外部 `.composer-context` 承载圆角与边框；`.queued-messages` 4 行（136px / 手机 144px）滚动；
 * - Q-02：单行 `34px / 36px`、`16px queue` 三点三线拖拽手柄、`14px text-muted` 正文（空降级 `"待执行消息"`）；
 * - Q-03：行内 20×20px 媒体缩略图 + `+N`、文件芯片（`FileIcon`）、圆角引用角标；
 * - Q-04：无边框 `.queued-steer-button`（`steer`/`retry`/`play`/`compactContext`）、暂停态样式、Claude 非 remoteQueue 第 0 行 `"立即执行全部"`；
 * - Q-05：`⋯` 按钮（28/32px）+ 整行右键 `(clientX, clientY)` 就地弹出 3 项菜单；
 * - 支持鼠标 4px 拖动、触屏长按 240ms 指针拖拽、HTML5 拖拽以及方向键 / `Alt+↑/↓` 键盘重排。
 */
export function QueueSection({
  items,
  backend = "codex",
  supportsRemoteQueue = true,
  supportsQueueSendNow = false,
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
    <section
      data-role="queue-section"
      aria-label={sectionAriaLabel}
      className={cn("queued-area flex w-full min-w-0 flex-col", draggingId && "queue-reordering", className)}
    >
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
          className="queued-messages block max-h-[136px] max-[760px]:max-h-[144px] min-h-0 overflow-y-auto overscroll-contain border-0 bg-transparent p-0 text-fg"
        >
          {items.map((item, idx) => (
            <QueuedMessageRow
              key={item.id}
              item={item}
              index={idx}
              backend={backend}
              supportsRemoteQueue={supportsRemoteQueue}
              supportsQueueSendNow={supportsQueueSendNow}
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
