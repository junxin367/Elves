import { type ContextMenuItem, type ContextMenuPoint, Icon, type PopoverMenuItem, cn } from "@elves/ui";
import { type KeyboardEvent, type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from "react";
import { performAndroidHapticFeedback } from "../../../../../assets/harness/platform.js";
import { QueuedEditRecoveryBanner, QueuedInlineAttachments, createQueuePointerDragController } from "./QueueRowParts";
import {
  QUEUE_DRAG_NOTICE_DEFAULT,
  QUEUE_STEER_PENDING_INDICATOR_DELAY_MS,
  type QueueDisplayItem,
  type QueueExtendedFields,
  type QueueSectionProps,
  type QueuedRowStateInput,
  QueuedRichPreviewText,
  QueuedRowControls,
  focusReorderedQueueHandle,
  isKeyboardContextMenuTrigger,
  isQueueSectionReorderAllowed,
  observeQueueSectionSendTiming,
  resolveQueuedRowStates,
} from "./QueueSectionParts";
import type { ConversationBackend } from "./conversationCoreModel";
import { moveQueuedMessageByDelta, moveQueuedMessageByIndex } from "./transcriptFeaturesModel";

export {
  focusReorderedQueueHandle,
  isKeyboardContextMenuTrigger,
  isQueueSectionReorderAllowed,
  observeQueueSectionSendTiming,
  type QueueDisplayItem,
  type QueueExtendedFields,
  type QueueSectionProps,
};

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
  readonly connected?: boolean;
  readonly isDragging: boolean;
  readonly isDragTarget: boolean;
  readonly onPointerDragStart: (event: ReactPointerEvent<HTMLElement>, itemId: string, fromHandle: boolean) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLElement>, allowPlainArrow: boolean) => void;
  readonly onSteerQueued?: (item: QueueDisplayItem) => void;
  readonly onPauseQueued?: (item: QueueDisplayItem) => void;
  readonly onResumeQueued?: (item: QueueDisplayItem) => void;
  readonly onEditQueued?: (item: QueueDisplayItem) => void;
  readonly onDeleteQueued?: (itemId: string) => void;
}

export function resolveQueuedRowPresentation(
  params: QueuedRowStateInput & {
    readonly onPauseQueued?: (item: QueueDisplayItem) => void;
    readonly onResumeQueued?: (item: QueueDisplayItem) => void;
    readonly onEditQueued?: (item: QueueDisplayItem) => void;
    readonly onDeleteQueued?: (itemId: string) => void;
  },
) {
  const { item } = params;
  const states = resolveQueuedRowStates(params);
  const { compact, accepted, awaitingReceipt, pendingInFlight, unavailable, alreadyPaused } = states;

  // 用户要求消息队列菜单使用“暂停消息”“删除消息”，操作仍作用于当前单条消息。（LP-0644 按 6072e9be6 恢复）
  // 用户要求在“消息队列更多”菜单删除项上方提供单条暂停功能；已暂停、待确认或不可操作的消息不再重复暂停。（LP-0644 按 6072e9be6 恢复）
  const menuItems: PopoverMenuItem[] = [
    ...(!compact && params.onEditQueued
      ? [
          {
            id: "edit",
            label: "编辑消息",
            icon: <Icon name="edit" size={14} />,
            // 用户要求（2026-12-09）：点击“编辑消息”直接将排队项取出为当前端普通草稿，不再受旧编辑事务身份或编辑栈上限限制。（LP-0644 按 6072e9be6 恢复）
            disabled: accepted || awaitingReceipt || pendingInFlight || unavailable || item.canEdit === false,
            onSelect: () => params.onEditQueued?.(item),
          },
        ]
      : []),
    ...(!accepted && params.onPauseQueued
      ? [
          {
            id: "pause",
            label: "暂停消息",
            icon: <Icon name="pauseMenu" size={14} />,
            disabled: alreadyPaused || awaitingReceipt || pendingInFlight || unavailable || item.canSendNow === false,
            onSelect: () => params.onPauseQueued?.(item),
          },
        ]
      : []),
    ...(params.onDeleteQueued
      ? [
          {
            id: "remove",
            label: accepted ? "移除已发送记录" : "删除消息",
            icon: <Icon name="trash" size={14} />,
            danger: true,
            disabled: pendingInFlight || unavailable || item.canDelete === false,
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
    compact: states.compact,
    accepted: states.accepted,
    awaitingReceipt: states.awaitingReceipt,
    pendingInFlight: states.pendingInFlight,
    steering: states.steering,
    showSteeringPending: states.showSteeringPending,
    manualPaused: states.manualPaused,
    retryable: states.retryable,
    alreadyPaused: states.alreadyPaused,
    showPausedBadge: states.showPausedBadge,
    isClaudeNativeOnly: states.isClaudeNativeOnly,
    showClaudeSendAll: states.showClaudeSendAll,
    showPerRowControls: states.showPerRowControls,
    primaryLabel: states.primaryLabel,
    primaryAriaLabel: states.primaryAriaLabel,
    primaryDisabled: states.primaryDisabled,
    primaryTitle: states.primaryTitle,
    menuDisabled: states.menuDisabled,
    topQuotesCount: states.topQuotesCount,
    previewText: states.previewText,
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
  connected,
  isDragging,
  isDragTarget,
  onPointerDragStart,
  onKeyDown,
  onSteerQueued,
  onPauseQueued,
  onResumeQueued,
  onEditQueued,
  onDeleteQueued,
}: QueuedMessageRowProps) {
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [contextPoint, setContextPoint] = useState<ContextMenuPoint | null>(null);
  // 用户要求（2026-12-24）：仅普通排队消息引导在途超过 1s 仍未成功时显示「引导中」过渡提示；
  // 优先基于回执 createdAt 计算已流逝时间，避免切换会话或重挂载时重新等待 1s。
  const isSteerTimingActive =
    item.action !== "compact" &&
    item.status !== "accepted" &&
    item.remoteDeliveryState !== "accepted" &&
    item.awaitingReceipt !== true &&
    item.submissionStatus !== "outcome-unknown" &&
    (item.status === "steering" || item.pendingAction === "steerQueued");
  const steeringStartedAtMs = typeof item.steeringStartedAtMs === "number" && Number.isFinite(item.steeringStartedAtMs) ? item.steeringStartedAtMs : undefined;
  const [steeringDelayed, setSteeringDelayed] = useState<boolean>(
    () => isSteerTimingActive && steeringStartedAtMs !== undefined && Date.now() - steeringStartedAtMs >= QUEUE_STEER_PENDING_INDICATOR_DELAY_MS,
  );

  useEffect(() => {
    if (!isSteerTimingActive) {
      setSteeringDelayed(false);
      return;
    }
    const elapsedMs = steeringStartedAtMs !== undefined ? Math.max(0, Date.now() - steeringStartedAtMs) : 0;
    const remainingMs = QUEUE_STEER_PENDING_INDICATOR_DELAY_MS - elapsedMs;
    if (remainingMs <= 0) {
      setSteeringDelayed(true);
      return;
    }
    setSteeringDelayed(false);
    const timer = setTimeout(() => {
      setSteeringDelayed(true);
    }, remainingMs);
    return () => clearTimeout(timer);
  }, [isSteerTimingActive, steeringStartedAtMs]);

  const {
    compact,
    accepted,
    awaitingReceipt,
    showSteeringPending,
    manualPaused,
    retryable,
    alreadyPaused,
    showPausedBadge,
    isClaudeNativeOnly,
    showClaudeSendAll,
    showPerRowControls,
    primaryLabel,
    primaryAriaLabel,
    primaryDisabled,
    primaryTitle,
    menuDisabled,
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
    connected,
    steeringDelayed,
    onPauseQueued,
    onResumeQueued,
    onEditQueued,
    onDeleteQueued,
  });

  // 按 6072e9be6 恢复（LP-0062 C2-0468）：队列项确认/表单状态变化时收起陈旧行内菜单，防止触发过时写操作。
  useEffect(() => {
    setMoreMenuOpen(false);
    setContextPoint(null);
  }, [
    item.pendingAction,
    item.awaitingReceipt,
    item.manualPaused,
    item.paused,
    item.remoteDeliveryState,
    item.submissionStatus,
    waitingForForm,
    compacting,
    busy,
  ]);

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
      aria-grabbed={isDragging ? "true" : undefined}
      onPointerDown={event => {
        if (!reorderAllowed || event.pointerType !== "mouse") return;
        const target = event.target as HTMLElement | null;
        if (target?.closest("button,a,input,textarea,select")) return;
        onPointerDragStart(event, item.id, false);
      }}
      onKeyDown={event => onKeyDown(event, false)}
      onContextMenu={event => {
        if (readOnly || isClaudeNativeOnly || (backend === "claude" && accepted) || contextMenuItems.length === 0) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest(".queued-drag-handle")) return;
        event.preventDefault();
        event.stopPropagation();
        const nativeEvt = event.nativeEvent as PointerEvent | MouseEvent;
        // 按 6072e9be6 恢复（LP-0644）：键盘右键锚定到该行更多按钮展开菜单，指针右键按指针坐标弹出。
        if (
          isKeyboardContextMenuTrigger({
            clientX: event.clientX,
            clientY: event.clientY,
            button: nativeEvt?.button,
            pointerType: (nativeEvt as PointerEvent | undefined)?.pointerType,
            pointerId: (nativeEvt as PointerEvent | undefined)?.pointerId,
          })
        ) {
          setContextPoint(null);
          if (!menuDisabled) setMoreMenuOpen(true);
          return;
        }
        setMoreMenuOpen(false);
        setContextPoint({ x: event.clientX, y: event.clientY });
      }}
      // 用户要求（UI-023）：消息队列暂停后排队项保持重构前 6072e9be6 基线配色（conversation.css:1202,1262），不叠加暖琥珀底色与文字降透。
      className={cn(
        "queued-message flex h-[34px] min-h-[34px] max-[760px]:h-[36px] max-[760px]:min-h-[36px] min-w-0 items-center gap-2 pr-[7px] pl-[10px]",
        "[&+.queued-message]:shadow-[inset_0_1px_var(--line)]",
        reorderAllowed && "cursor-grab",
        isDragging && "queued-dragging relative z-[1] bg-hover opacity-65 shadow-[inset_0_0_0_1px_var(--line)]",
        isDragTarget && "bg-accent-solid/10 shadow-[inset_0_2px_0_var(--accent-solid)]",
      )}
    >
      {!readOnly && !isClaudeNativeOnly ? (
        <button
          type="button"
          data-role="queued-drag-handle"
          aria-label="拖动调整排队顺序"
          aria-keyshortcuts="ArrowUp ArrowDown"
          title="拖动消息或左侧手柄排序；手机请长按手柄，也可使用上下方向键"
          disabled={!reorderAllowed}
          onClick={event => event.preventDefault()}
          onDragStart={event => event.preventDefault()}
          onPointerDown={event => {
            if (reorderAllowed) onPointerDragStart(event, item.id, true);
          }}
          onKeyDown={event => onKeyDown(event, true)}
          onContextMenu={event => {
            event.preventDefault();
            event.stopPropagation();
          }}
          // 对齐 6072e9be6 conversation.css:1257：禁止触屏长按手柄弹出系统菜单及默认拖拽手势。
          className="queued-message-icon queued-drag-handle elves-focus-ring -mx-[6px] grid h-7 w-7 shrink-0 cursor-grab touch-none place-items-center rounded-[6px] border-0 bg-transparent p-1.5 text-muted select-none [-webkit-touch-callout:none] [-webkit-user-drag:none] hover:text-fg active:cursor-grabbing disabled:cursor-default disabled:opacity-40"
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

      <QueuedRichPreviewText item={item} previewText={previewText} compact={compact} />

      {showPausedBadge ? (
        <span
          data-role="queued-paused-badge"
          title={item.pausedReason || "已暂停自动发送"}
          className="queued-paused-badge inline-flex shrink-0 items-center rounded-full border border-line bg-[color-mix(in_srgb,var(--text)_5%,transparent)] px-[7px] py-[1px] text-[length:var(--control-font-size-sm,12px)] leading-[1.4] whitespace-nowrap text-muted select-none"
        >
          已暂停
        </span>
      ) : null}

      <QueuedRowControls
        item={item}
        backend={backend}
        active={active}
        readOnly={readOnly}
        busy={busy}
        compacting={compacting}
        compact={compact}
        accepted={accepted}
        awaitingReceipt={awaitingReceipt}
        showSteeringPending={showSteeringPending}
        manualPaused={manualPaused}
        retryable={retryable}
        showClaudeSendAll={showClaudeSendAll}
        showPerRowControls={showPerRowControls}
        primaryLabel={primaryLabel}
        primaryAriaLabel={primaryAriaLabel}
        primaryDisabled={primaryDisabled}
        primaryTitle={primaryTitle}
        menuDisabled={menuDisabled}
        menuItems={menuItems}
        contextMenuItems={contextMenuItems}
        moreMenuOpen={moreMenuOpen}
        setMoreMenuOpen={setMoreMenuOpen}
        contextPoint={contextPoint}
        setContextPoint={setContextPoint}
        hasPrimaryAction={Boolean(onSteerQueued || onResumeQueued)}
        onPrimaryClick={handlePrimaryClick}
        onClaudeSendAll={() => onSteerQueued?.(item)}
      />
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
// 用户要求侧边会话与主会话共用同一套排队消息展示、拖拽/键盘排序、引导/重试按钮与更多/右键操作菜单。（LP-0642 按 6072e9be6 恢复）
export function QueueSection({
  items,
  threadId = null,
  backend = "codex",
  supportsRemoteQueue = true,
  supportsQueueSendNow = false,
  active = true,
  compacting = false,
  waitingForForm = false,
  readOnly = false,
  busy = false,
  connected = true,
  paneVisible = true,
  paneDisposed = false,
  recovery = null,
  onNotice,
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
  queuedEditRecoveryBusy,
  className,
}: QueueSectionProps) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusHandleIdRef = useRef<string | null>(null);
  const renderStartedAt = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
  const latestItemsRef = useRef(items);
  latestItemsRef.current = items;
  const latestCallbacksRef = useRef({ onReorderQueued, onNotice });
  latestCallbacksRef.current = { onReorderQueued, onNotice };
  const latestPaneActiveRef = useRef(!paneDisposed && paneVisible !== false);
  latestPaneActiveRef.current = !paneDisposed && paneVisible !== false;
  const dragControllerRef = useRef<ReturnType<typeof createQueuePointerDragController> | null>(null);

  if (!dragControllerRef.current) {
    dragControllerRef.current = createQueuePointerDragController({
      pointerDragThresholdPx: POINTER_DRAG_THRESHOLD_PX,
      touchLongPressMs: TOUCH_LONG_PRESS_MS,
      onStateChange: ({ draggingId: nextDragging, dragOverId: nextOver }) => {
        setDraggingId(nextDragging);
        setDragOverId(nextOver);
      },
      onCommit: (sourceId, targetId) => {
        if (!latestPaneActiveRef.current) return;
        const current = latestItemsRef.current;
        const fromIndex = current.findIndex(item => item.id === sourceId);
        const toIndex = current.findIndex(item => item.id === targetId);
        if (fromIndex >= 0 && toIndex >= 0) {
          latestCallbacksRef.current.onReorderQueued?.(moveQueuedMessageByIndex(current, fromIndex, toIndex).map(item => item.id));
        }
      },
      onCancelNotice: message => {
        const notify = latestCallbacksRef.current.onNotice ?? QUEUE_DRAG_NOTICE_DEFAULT;
        notify(message, false);
      },
    });
  }

  const itemIdsKey = items.map(item => item.id).join("\u0000");

  useEffect(() => {
    dragControllerRef.current?.handleItemsChanged(items.map(item => item.id));
    if (pendingFocusHandleIdRef.current) {
      const targetId = pendingFocusHandleIdRef.current;
      pendingFocusHandleIdRef.current = null;
      focusReorderedQueueHandle(listRef.current, targetId);
    }
  }, [itemIdsKey]);

  // 按 6072e9be6 恢复（LP-0052）：每次队列 DOM 提交后上报队列渲染/移除观察。
  useEffect(() => {
    if (paneDisposed || !paneVisible || !sectionRef.current) return;
    const now = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
    observeQueueSectionSendTiming(threadId, sectionRef.current, Math.max(0, now - renderStartedAt));
  }, [itemIdsKey, paneDisposed, paneVisible, threadId]);

  useEffect(() => {
    if (paneDisposed || !paneVisible) {
      dragControllerRef.current?.finish({ commit: false });
      setDraggingId(null);
      setDragOverId(null);
    }
  }, [paneDisposed, paneVisible]);

  useEffect(() => {
    return () => {
      dragControllerRef.current?.finish({ commit: false });
    };
  }, []);

  // 按 6072e9be6 恢复（LP-0647）：旧位置 assets/harness/features/queue/queued-edit-recovery.js:231-232
  // committed / canceled 态保留恢复横幅并展示核对提醒，不再直接隐藏。
  const showRecovery = Boolean(recovery);
  if (items.length === 0 && !showRecovery) return null;

  const reorderAllowed = isQueueSectionReorderAllowed(items, {
    hasOnReorder: Boolean(onReorderQueued),
    readOnly,
    busy,
    backend,
    supportsRemoteQueue,
    paneVisible,
    paneDisposed,
  });

  const commitReorder = (nextItems: readonly QueueDisplayItem[]) => {
    onReorderQueued?.(nextItems.map(item => item.id));
  };

  const handlePointerDragStart = (event: ReactPointerEvent<HTMLElement>, sourceId: string, fromHandle: boolean) => {
    if (!reorderAllowed) return;
    dragControllerRef.current?.start(
      {
        pointerId: event.pointerId,
        pointerType: event.pointerType,
        button: event.button,
        isPrimary: event.isPrimary,
        clientX: event.clientX,
        clientY: event.clientY,
        isTrusted: event.nativeEvent?.isTrusted === true,
        preventDefault: () => event.preventDefault(),
      },
      sourceId,
      fromHandle,
      items.map(item => item.id),
      listRef.current,
    );
  };

  const handleRowKeyDown = (event: KeyboardEvent<HTMLElement>, item: QueueDisplayItem, allowPlainArrow: boolean) => {
    if (!reorderAllowed || dragControllerRef.current?.isActive()) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    if (!allowPlainArrow && !event.altKey) return;
    event.preventDefault();
    const moved = moveQueuedMessageByDelta(items, item.id, event.key === "ArrowUp" ? -1 : 1);
    if (moved.changed) {
      if (event.nativeEvent?.isTrusted === true) performAndroidHapticFeedback("drag-tick");
      pendingFocusHandleIdRef.current = item.id;
      commitReorder(moved.items);
    }
  };

  const acceptedCount = items.filter(item => item.status === "accepted" || item.remoteDeliveryState === "accepted").length;
  const sectionAriaLabel =
    `${supportsRemoteQueue ? "远程待发送队列" : "原生消息队列"}，${items.length - acceptedCount} 条待执行` +
    (acceptedCount > 0 ? `，${acceptedCount} 条已发送待同步` : "");

  return (
    <section
      ref={sectionRef}
      data-role="queue-section"
      aria-label={sectionAriaLabel}
      className={cn("queued-area flex w-full min-w-0 flex-col", draggingId && "queue-reordering", className)}
    >
      {showRecovery && recovery ? (
        <QueuedEditRecoveryBanner
          recovery={recovery}
          readOnly={readOnly}
          busy={queuedEditRecoveryBusy ?? busy}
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
              connected={connected}
              isDragging={draggingId === item.id}
              isDragTarget={dragOverId === item.id && draggingId !== item.id}
              onPointerDragStart={handlePointerDragStart}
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
