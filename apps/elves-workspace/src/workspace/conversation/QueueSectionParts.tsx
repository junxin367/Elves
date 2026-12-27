import { ContextMenu, type ContextMenuItem, type ContextMenuPoint, Icon, PopoverMenu, type PopoverMenuItem, Spinner, cn, showToast } from "@elves/ui";
import { observeSendTimingQueue } from "../../protocol/composer/send-timing";
import type { ExtendedQueuedEditRecoveryState } from "./QueueRowParts";
import { parseFileMentionPath, quoteIconName } from "./composerFileMentions";
import type { ConversationBackend } from "./conversationCoreModel";
import { type InlineRichSegment, buildInlineSegmentsFromDraft, buildInlineSegmentsFromPrompt, hasRichChipSegment } from "./inlineRichSegments";
import { type QueuedMessageItem, canReorderQueuedMessages } from "./transcriptFeaturesModel";

/** 队列展示项兼容扩展字段（向后兼容基础 QueuedMessageItem）。 */
export interface QueueExtendedFields {
  readonly action?: "compact" | "message";
  readonly manualPaused?: boolean;
  readonly paused?: boolean;
  readonly pausedReason?: string;
  readonly remoteDeliveryState?: "accepted" | "queued";
  readonly awaitingReceipt?: boolean;
  readonly pendingAction?: "steerQueued" | "pauseQueued" | "resumeQueued";
  readonly steeringStartedAtMs?: number;
  readonly submissionStatus?: string;
  readonly actionBusy?: boolean;
  readonly canSendNow?: boolean;
}

export type QueueDisplayItem = QueuedMessageItem & QueueExtendedFields;

export interface QueueSectionProps {
  readonly items: readonly QueueDisplayItem[];
  readonly threadId?: string | null;
  readonly backend?: ConversationBackend;
  readonly supportsRemoteQueue?: boolean;
  /** Claude 非 remoteQueue 会话是否开放第 0 行「立即执行全部」 */
  readonly supportsQueueSendNow?: boolean;
  readonly active?: boolean;
  readonly compacting?: boolean;
  readonly waitingForForm?: boolean;
  readonly readOnly?: boolean;
  readonly busy?: boolean;
  /** 按 6072e9be6 恢复（LP-0652）：离线时禁用排队行「编辑消息」等写操作菜单 */
  readonly connected?: boolean;
  /** 按 6072e9be6 恢复（LP-0057）：旧位置 queued-edit-recovery.js:122，仅在真实 busy（不含待确认回执本身）时禁用恢复横幅按钮 */
  readonly queuedEditRecoveryBusy?: boolean;
  // 按 6072e9be6 恢复（LP-0078 C2-1320）：旧位置 assets/harness/features/queue/queue.js:256-264
  // 隐藏或已销毁的侧边面板必须禁用拖拽手柄且结束拖拽时绝不提交 reorderQueued。
  readonly paneVisible?: boolean;
  readonly paneDisposed?: boolean;
  readonly recovery?: ExtendedQueuedEditRecoveryState | null;
  readonly onNotice?: (message: string, isError?: boolean) => void;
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

export const QUEUE_DRAG_NOTICE_DEFAULT = (message: string, isError = false) => {
  showToast(message, { variant: isError ? "error" : "info" });
};

/**
 * 按 6072e9be6 恢复（LP-0052）：旧位置 assets/harness/features/queue/queue.js:856,881；
 * 队列 DOM 渲染完成后通知 send-timing 观察排队项挂载与引导移除，严格限定在当前面板已连接节点内。
 */
export function observeQueueSectionSendTiming(threadId: string | null | undefined, root: Element | null | undefined, durationMs = 0): void {
  const resolvedId =
    (typeof threadId === "string" && threadId.trim()) || root?.closest?.('[data-role="conversation-pane"]')?.getAttribute("data-thread-id")?.trim() || "";
  if (!resolvedId || !root) return;
  observeSendTimingQueue(resolvedId, root, Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0);
}

/**
 * 按 6072e9be6 恢复（LP-0078 C2-1320）：旧位置 assets/harness/features/queue/queue.js:256-264。
 * 已销毁或隐藏侧边面板禁止队列拖拽与排序提交。
 */
export function isQueueSectionReorderAllowed(
  items: readonly QueueDisplayItem[],
  options: {
    readonly hasOnReorder?: boolean;
    readonly readOnly?: boolean;
    readonly busy?: boolean;
    readonly backend?: ConversationBackend;
    readonly supportsRemoteQueue?: boolean;
    readonly paneVisible?: boolean;
    readonly paneDisposed?: boolean;
  } = {},
): boolean {
  if (!options.hasOnReorder || options.paneDisposed === true || options.paneVisible === false) {
    return false;
  }
  if (
    !items.every(
      item =>
        item.remoteDeliveryState !== "accepted" &&
        item.awaitingReceipt !== true &&
        !item.pendingAction &&
        item.actionBusy !== true &&
        (!item.submissionStatus || item.submissionStatus === "queued"),
    )
  ) {
    return false;
  }
  return canReorderQueuedMessages(items, {
    readOnly: options.readOnly,
    busy: options.busy,
    backend: options.backend,
    supportsRemoteQueue: options.supportsRemoteQueue,
  });
}

/** 按 6072e9be6 恢复（LP-0643）：旧位置 assets/harness/features/queue/queue.js:222-233，键盘重排后回焦原手柄并滚入可视区域。 */
export function focusReorderedQueueHandle(
  listRoot: {
    scrollTop: number;
    readonly getBoundingClientRect?: () => { readonly top: number; readonly bottom: number };
    readonly querySelectorAll?: (selector: string) => Iterable<any>;
  } | null,
  messageId: string | null | undefined,
): boolean {
  if (!listRoot || !messageId || typeof listRoot.querySelectorAll !== "function") return false;
  const rows = [...listRoot.querySelectorAll(".queued-message[data-message-id]")];
  const row = rows.find(entry => entry?.dataset?.messageId === messageId);
  if (!row) return false;
  const handle = row.querySelector?.(".queued-drag-handle");
  handle?.focus?.({ preventScroll: true });
  const bounds = listRoot.getBoundingClientRect?.();
  const rowBounds = row.getBoundingClientRect?.();
  if (bounds && rowBounds) {
    if (rowBounds.top < bounds.top) listRoot.scrollTop -= bounds.top - rowBounds.top;
    else if (rowBounds.bottom > bounds.bottom) listRoot.scrollTop += rowBounds.bottom - bounds.bottom;
  }
  return true;
}

/** 按 6072e9be6 恢复（LP-0644）：旧位置 assets/harness/features/queue/queue.js:777-785，区分键盘与指针触发右键菜单。 */
export function isKeyboardContextMenuTrigger(event: {
  readonly clientX: number;
  readonly clientY: number;
  readonly button?: number;
  readonly pointerType?: string;
  readonly pointerId?: number;
}): boolean {
  const hasPoint =
    Number.isFinite(event.clientX) && Number.isFinite(event.clientY) && event.clientX >= 0 && event.clientY >= 0 && (event.clientX > 0 || event.clientY > 0);
  const touchOrPen = (event.pointerType === "touch" || event.pointerType === "pen") && hasPoint;
  return !touchOrPen && (event.button === -1 || event.pointerType === "" || event.pointerId === -1 || !hasPoint);
}

/** 用户要求（2026-12-24）：普通排队消息引导在途超过 1s 仍未成功时，才显示「引导中」过渡提示与转圈图标。 */
export const QUEUE_STEER_PENDING_INDICATOR_DELAY_MS = 1000;

export interface QueuedRowStateInput {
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
  readonly connected?: boolean;
  /** 引导在途是否已超过 1s 延迟门槛；仅影响「引导中」过渡提示，不影响禁用锁。 */
  readonly steeringDelayed?: boolean;
}

export function resolveQueuedRowStates(params: QueuedRowStateInput) {
  const { item, index, backend, supportsRemoteQueue, supportsQueueSendNow, active, compacting, waitingForForm, readOnly, busy, connected, steeringDelayed } =
    params;
  const compact = item.action === "compact";
  const accepted = item.status === "accepted" || item.remoteDeliveryState === "accepted";
  const awaitingReceipt = item.awaitingReceipt === true || item.submissionStatus === "outcome-unknown";
  const pendingAction = awaitingReceipt ? undefined : item.pendingAction;
  const steering = !awaitingReceipt && (item.status === "steering" || pendingAction === "steerQueued");
  const pausing = pendingAction === "pauseQueued";
  const resuming = pendingAction === "resumeQueued";
  const pendingInFlight = steering || pausing || resuming;
  // 用户要求（2026-12-24）：暂停/恢复/排队压缩不显示过渡文案与转圈图标；
  // 仅普通排队消息在引导在途超过 1s（QUEUE_STEER_PENDING_INDICATOR_DELAY_MS）仍未成功时，才切换为「引导中」与转圈图标。
  const showSteeringPending = !accepted && !awaitingReceipt && !compact && steering && steeringDelayed === true;
  const submissionBusy = Boolean(item.submissionStatus && item.submissionStatus !== "queued");
  const unavailable = readOnly || busy || connected === false || item.actionBusy === true || submissionBusy;

  // 用户要求（queue.js:572）：手动暂停单条消息不论是否执行中均变为“重试”并调 resumeQueued；非手动暂停空闲时显示“重试”。
  // 保持不被 pendingInFlight / submissionBusy 遮盖原暂停/重试态，在途未满 1s（以及暂停/恢复/排队压缩全程）维持原按钮显示并禁用防重复提交；
  // 异常核对仍保留「待确认」，已受理待同步仍保留「已发送」。
  const manualPaused = !accepted && !awaitingReceipt && item.manualPaused === true;
  const alreadyPaused =
    typeof item.paused === "boolean" ? item.paused : manualPaused || (typeof item.pausedReason === "string" && item.pausedReason.trim().length > 0);
  const retryable =
    manualPaused ||
    (!active && !accepted && !awaitingReceipt && (alreadyPaused || (typeof item.pausedReason === "string" && item.pausedReason.trim().length > 0)));
  // 用户要求（2026-12-26，阶段 0.6 第 2.2 节）：停止/失败/退出时核实未生效退回排队区及暂停中的排队项须清晰标出“已暂停”。
  const showPausedBadge = !accepted && !awaitingReceipt && !showSteeringPending && alreadyPaused;

  const isClaudeNativeOnly = backend === "claude" && !supportsRemoteQueue;
  const showClaudeSendAll = isClaudeNativeOnly && supportsQueueSendNow && index === 0 && !readOnly;
  const showPerRowControls = !readOnly && !isClaudeNativeOnly;

  const primaryLabel = accepted
    ? "已发送"
    : awaitingReceipt
      ? "待确认"
      : showSteeringPending
        ? "引导中"
        : retryable
          ? "重试"
          : compact
            ? active
              ? "等待执行"
              : "执行"
            : "引导";

  // 按 6072e9be6 恢复（LP-0643 / LP-0644）：旧位置 assets/harness/features/queue/queue.js:657-675；
  // 2026-12-24 按用户要求移除暂停/恢复过渡文案，仅普通引导超过 1s 后显示「正在引导此队列消息」。
  const primaryAriaLabel = accepted
    ? "消息已发送，队列记录待同步"
    : awaitingReceipt
      ? "队列消息结果待确认"
      : showSteeringPending
        ? "正在引导此队列消息"
        : manualPaused
          ? "重试此队列消息"
          : compact
            ? active
              ? "等待当前任务结束后压缩"
              : "执行排队压缩"
            : retryable
              ? "重试此队列消息"
              : "引导此队列消息";

  // 用户要求压缩期间仅限制引导；编辑、删除、暂停/恢复及排序继续按各自的队列状态判断。（LP-0644 按 6072e9be6 恢复）
  const primaryDisabled =
    accepted ||
    awaitingReceipt ||
    pendingInFlight ||
    unavailable ||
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
  const menuDisabled = unavailable || (backend === "claude" && accepted);

  return {
    compact,
    accepted,
    awaitingReceipt,
    pendingInFlight,
    steering,
    showSteeringPending,
    unavailable,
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
  };
}

export function resolveQueuedPreviewSegments(item: QueueDisplayItem, previewText: string, compact: boolean): readonly InlineRichSegment[] | null {
  if (compact) return null;
  const hasMeta = Boolean((item.inlineQuotes?.length ?? 0) > 0 || (item.fileMentions?.length ?? 0) > 0 || (item.skills?.length ?? 0) > 0);
  if (!hasMeta) return null;
  const opts = {
    inlineQuotes: item.inlineQuotes,
    fileMentions: item.fileMentions,
    skills: item.skills,
    singleLine: true,
    trimOuterWhitespace: true,
  } as const;
  if (typeof item.composerDraftText === "string") {
    const draftSegments = buildInlineSegmentsFromDraft(item.composerDraftText, opts);
    if (hasRichChipSegment(draftSegments)) return draftSegments;
  }
  const promptSegments = buildInlineSegmentsFromPrompt(item.displayPrompt || item.prompt || previewText, opts);
  return hasRichChipSegment(promptSegments) ? promptSegments : null;
}

// 用户要求排队消息中的引用标签与编辑框、已发送气泡保持一致视觉（含语义图标、胶囊边底、12px 右侧溢出渐隐与富文本复制属性），
// 同时维持单行 34px（窄屏 36px）紧凑高度不换行、不撑高队列条。
export function QueuedRichPreviewText({
  item,
  previewText,
  compact,
}: {
  readonly item: QueueDisplayItem;
  readonly previewText: string;
  readonly compact: boolean;
}) {
  const segments = resolveQueuedPreviewSegments(item, previewText, compact);
  if (!segments) {
    return <p className="queued-message-text m-0 min-w-0 flex-1 truncate text-[1rem] leading-[1.4] text-muted">{previewText}</p>;
  }
  return (
    <p className="queued-message-text is-rich m-0 min-w-0 flex-1 truncate text-[1rem] leading-[1.4] text-muted">
      {segments.map((seg, idx) => {
        if (seg.kind === "text") {
          return <span key={`t-${idx}`}>{seg.text}</span>;
        }
        if (seg.kind === "inlineQuote") {
          const kind = seg.quote.kind === "code" ? "code" : "message";
          const role = seg.quote.role || "";
          const rawQuoteText = (seg.quote.text || seg.quote.preview || seg.label).trim();
          const iconName = quoteIconName({ kind, role }) === "code" ? "code" : "quote";
          return (
            <span
              key={`iq-${idx}-${seg.quote.id}`}
              className="inline-quote queued-inline-quote"
              data-elves-inline-quote="1"
              data-kind={kind}
              data-role={role || undefined}
              data-inline-quote-source-message-id={seg.quote.sourceMessageId || undefined}
              data-inline-quote-source-thread-id={seg.quote.sourceThreadId || undefined}
              data-inline-quote-language={seg.quote.language || undefined}
              data-inline-quote-text={rawQuoteText}
              title={rawQuoteText}
            >
              <span className="inline-quote-icon" aria-hidden="true">
                <Icon name={iconName} size={14} />
              </span>
              <span className={cn("inline-quote-label", kind === "code" && "is-mono")}>{seg.label}</span>
            </span>
          );
        }
        if (seg.kind === "fileMention") {
          const parsed = parseFileMentionPath(seg.mention.path || "");
          const cleanPath = parsed.path || seg.mention.path;
          const isDir = Boolean(seg.mention.isDir || parsed.isDirHint);
          const displayPath = isDir ? `${cleanPath}/` : cleanPath;
          return (
            <span
              key={`fm-${idx}-${cleanPath}`}
              className="inline-file queued-inline-file"
              data-elves-file-mention="1"
              data-file-mention-path={cleanPath}
              data-file-mention-dir={isDir ? "true" : "false"}
              data-file-mention-project-id={seg.mention.projectId || undefined}
              data-file-mention-unresolved={seg.mention.unresolved ? "true" : undefined}
              title={displayPath}
            >
              <span className="inline-file-name">{seg.label}</span>
            </span>
          );
        }
        return (
          <span
            key={`sk-${idx}-${seg.skill.name}`}
            className="inline-skill queued-inline-skill"
            data-elves-skill="1"
            data-skill-name={seg.skill.name}
            data-skill-path={seg.skill.path || undefined}
            data-skill-display-name={seg.label}
            data-skill-backend={seg.skill.backend || undefined}
            title={seg.skill.path || seg.label}
          >
            <span className="inline-skill-name">{seg.label}</span>
          </span>
        );
      })}
    </p>
  );
}

export interface QueuedRowControlsProps {
  readonly item: QueueDisplayItem;
  readonly backend: ConversationBackend;
  readonly active: boolean;
  readonly readOnly: boolean;
  readonly busy: boolean;
  readonly compacting: boolean;
  readonly compact: boolean;
  readonly accepted: boolean;
  readonly awaitingReceipt: boolean;
  readonly showSteeringPending: boolean;
  readonly manualPaused: boolean;
  readonly retryable: boolean;
  readonly showClaudeSendAll: boolean;
  readonly showPerRowControls: boolean;
  readonly primaryLabel: string;
  readonly primaryAriaLabel: string;
  readonly primaryDisabled: boolean;
  readonly primaryTitle?: string;
  readonly menuDisabled: boolean;
  readonly menuItems: readonly PopoverMenuItem[];
  readonly contextMenuItems: readonly ContextMenuItem[];
  readonly moreMenuOpen: boolean;
  readonly setMoreMenuOpen: (open: boolean) => void;
  readonly contextPoint: ContextMenuPoint | null;
  readonly setContextPoint: (point: ContextMenuPoint | null) => void;
  readonly hasPrimaryAction: boolean;
  readonly onPrimaryClick: () => void;
  readonly onClaudeSendAll: () => void;
}

export function QueuedRowControls({
  backend,
  active,
  readOnly,
  busy,
  compacting,
  compact,
  accepted,
  awaitingReceipt,
  showSteeringPending,
  manualPaused,
  retryable,
  showClaudeSendAll,
  showPerRowControls,
  primaryLabel,
  primaryAriaLabel,
  primaryDisabled,
  primaryTitle,
  menuDisabled,
  menuItems,
  contextMenuItems,
  moreMenuOpen,
  setMoreMenuOpen,
  contextPoint,
  setContextPoint,
  hasPrimaryAction,
  onPrimaryClick,
  onClaudeSendAll,
}: QueuedRowControlsProps) {
  return (
    <>
      {showClaudeSendAll ? (
        <button
          type="button"
          data-role="queued-send-all-btn"
          aria-label="停止当前回复并执行全部排队消息，保留原版 CLI 未发送草稿"
          title="停止当前回复并执行全部排队消息，保留原版 CLI 未发送草稿"
          disabled={!active || readOnly || busy || compacting || awaitingReceipt || accepted}
          onClick={onClaudeSendAll}
          className="queued-steer-button elves-focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] border-0 bg-transparent px-[7px] text-[length:var(--control-font-size-sm,12px)] text-muted hover:enabled:bg-hover hover:enabled:text-fg disabled:cursor-not-allowed disabled:opacity-45"
        >
          <Icon name="play" size={14} />
          <span>立即执行全部</span>
        </button>
      ) : null}

      {showPerRowControls ? (
        <div className="flex shrink-0 items-center gap-0.5">
          {hasPrimaryAction ? (
            <button
              type="button"
              data-role="queued-steer-btn"
              data-action={manualPaused ? "resume" : retryable ? "retry" : compact ? "compact" : "steer"}
              disabled={primaryDisabled}
              title={primaryTitle}
              aria-label={primaryAriaLabel}
              onClick={onPrimaryClick}
              // 用户要求（UI-023）：暂停态排队项「重试」按钮保持与重构前 6072e9be6 基线一致的次要文本色（conversation.css:1271 color: var(--muted)），不使用亮橙告警色。
              className="queued-steer-button elves-focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] border-0 bg-transparent px-[7px] text-[length:var(--control-font-size-sm,12px)] text-muted hover:enabled:bg-hover hover:enabled:text-fg disabled:cursor-not-allowed disabled:opacity-45"
            >
              {showSteeringPending ? (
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
              // 用户要求对齐 6072e9be6 queue.js:724-733 与 ui/popup.js:783：排队更多菜单默认优先向下展开，下方放不下且上方更大时自动向上翻转。
              side="bottom"
              menuWidth={112}
              popupAutoWidth
              trigger={
                <button
                  type="button"
                  data-role="queued-more-btn"
                  aria-label="排队消息操作"
                  disabled={menuDisabled}
                  onKeyDown={event => {
                    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !menuDisabled) {
                      event.preventDefault();
                      setMoreMenuOpen(true);
                    }
                  }}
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
    </>
  );
}
