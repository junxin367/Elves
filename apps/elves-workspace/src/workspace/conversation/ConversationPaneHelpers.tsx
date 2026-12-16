import { Badge, Button, Icon } from "@elves/ui";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import {
  type ApprovalDockMode,
  type ApprovalRequestItem,
  type ComposerAttachmentRef,
  type ConversationPaneIdentity,
  type ElicitationRequestItem,
  type QuestionRequestItem,
  REASONING_EFFORT_FIELD_LABEL,
  type TopQuoteCard,
  type TranscriptItem,
  type TranscriptMediaAsset,
  type TranscriptWindowMode,
  USER_MSG_NAV_FLASH_MS,
  type UserMessageNavEntry,
  isApprovalDockComposerCompact,
  resolveActiveDockLayer,
  shouldSuppressReadReport,
  transitionApprovalDockMode,
} from "./conversationModel";

export function SubagentMetaHeader({
  instanceLabel,
  modelLabel,
  effortLabel,
}: {
  readonly instanceLabel: string;
  readonly modelLabel: string;
  readonly effortLabel: string;
}) {
  return (
    <header
      data-role="subagent-meta-bar"
      className="conversation-pane-meta flex h-9 min-h-9 shrink-0 items-center justify-between gap-2 border-b border-line bg-side px-3 text-[length:var(--control-font-size-sm,12px)] select-none [-webkit-user-select:none]"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Icon name="server" size={14} className="text-muted" />
        <span className="truncate font-medium text-fg">{instanceLabel}</span>
        <span className="text-muted">·</span>
        <span className="truncate text-fg-secondary">{modelLabel}</span>
        {effortLabel ? (
          <>
            <span className="text-muted">·</span>
            <span className="shrink-0 text-muted">
              {REASONING_EFFORT_FIELD_LABEL}：{effortLabel}
            </span>
          </>
        ) : null}
      </div>
      <Badge variant="neutral" size="sm">
        只读
      </Badge>
    </header>
  );
}

export function PreservedReceiptsFooter({
  preservedReceipts,
  onCheckReceiptStatus,
}: {
  readonly preservedReceipts: readonly TranscriptItem[];
  readonly onCheckReceiptStatus?: (receipt: TranscriptItem) => void;
}) {
  if (preservedReceipts.length === 0) return null;
  return (
    <div data-role="unknown-receipts-banner" className="mx-auto flex w-full max-w-[var(--conversation-width,950px)] flex-col gap-1.5 px-4 py-2">
      {preservedReceipts.map(receipt => (
        <div
          key={receipt.clientReceiptId || receipt.id}
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-warning-text/35 bg-warning-text/10 px-3 py-2 text-[length:var(--control-font-size-sm,12px)] text-fg"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <Icon name="alertTriangle" size={14} className="shrink-0 text-warning-text" />
            <span className="truncate">消息发送结果待核对（不会自动重发）：{receipt.text}</span>
          </span>
          {onCheckReceiptStatus ? (
            <Button variant="text" size="sm" compact onClick={() => onCheckReceiptStatus(receipt)}>
              核对状态
            </Button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function useConversationPaneInteractions({
  transcriptHostRef,
  onJumpToMessage,
  onJumpToQuoteSource,
}: {
  readonly transcriptHostRef: RefObject<HTMLDivElement | null>;
  readonly onJumpToMessage?: (messageId: string, entry?: UserMessageNavEntry) => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
}) {
  const [leftGutterPx, setLeftGutterPx] = useState(0);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [lightboxState, setLightboxState] = useState<{
    open: boolean;
    src: string;
    alt: string;
    items: readonly TranscriptMediaAsset[];
    activeIndex: number;
  }>({
    open: false,
    src: "",
    alt: "",
    items: [],
    activeIndex: 0,
  });

  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const host = transcriptHostRef.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    const updateGutter = () => {
      const width = host.clientWidth;
      setLeftGutterPx(Math.max(0, (width - Math.min(width, 950)) / 2));
    };
    updateGutter();
    const observer = new ResizeObserver(updateGutter);
    observer.observe(host);
    return () => observer.disconnect();
  }, [transcriptHostRef]);

  useEffect(
    () => () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    },
    [],
  );

  const handleJumpToMessage = useCallback(
    (messageId: string, entry?: UserMessageNavEntry) => {
      setHighlightedMessageId(messageId);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => {
        setHighlightedMessageId(prev => (prev === messageId ? null : prev));
      }, USER_MSG_NAV_FLASH_MS);

      const host = transcriptHostRef.current;
      if (host) {
        const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(messageId) : messageId.replace(/"/g, '\\"');
        const targetEl = host.querySelector(`[data-message-id="${escaped}"]`);
        if (targetEl instanceof HTMLElement) targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      onJumpToMessage?.(messageId, entry);
    },
    [onJumpToMessage, transcriptHostRef],
  );

  const handleJumpToQuoteSource = useCallback(
    (quote: TopQuoteCard) => {
      if (quote.sourceMessageId) handleJumpToMessage(quote.sourceMessageId);
      onJumpToQuoteSource?.(quote);
    },
    [handleJumpToMessage, onJumpToQuoteSource],
  );

  const handleOpenMediaImage = useCallback((asset: TranscriptMediaAsset, allMedia: readonly TranscriptMediaAsset[]) => {
    const images = allMedia.filter(entry => entry.kind === "image" && Boolean(entry.url));
    const idx = Math.max(
      0,
      images.findIndex(entry => entry.id === asset.id),
    );
    setLightboxState({ open: true, src: asset.url, alt: asset.alt || "预览图片", items: images, activeIndex: idx });
  }, []);

  const handlePreviewAttachmentImage = useCallback((attachment: ComposerAttachmentRef) => {
    if (!attachment.previewUrl) return;
    const item: TranscriptMediaAsset = { id: attachment.id, kind: "image", url: attachment.previewUrl, alt: attachment.name };
    setLightboxState({ open: true, src: attachment.previewUrl, alt: attachment.name, items: [item], activeIndex: 0 });
  }, []);

  return {
    leftGutterPx,
    highlightedMessageId,
    lightboxState,
    setLightboxState,
    handleJumpToMessage,
    handleJumpToQuoteSource,
    handleOpenMediaImage,
    handlePreviewAttachmentImage,
  };
}

export function useConversationDockController({
  pane,
  windowMode,
  itemsCount,
  onMarkRead,
  approvals,
  questions,
  elicitations,
  controlledDockMode,
  onDockModeChange,
}: {
  readonly pane: ConversationPaneIdentity;
  readonly windowMode: TranscriptWindowMode;
  readonly itemsCount: number;
  readonly onMarkRead?: (threadId: string) => void;
  readonly approvals: readonly ApprovalRequestItem[];
  readonly questions: readonly QuestionRequestItem[];
  readonly elicitations: readonly ElicitationRequestItem[];
  readonly controlledDockMode?: ApprovalDockMode;
  readonly onDockModeChange?: (nextMode: ApprovalDockMode) => void;
}) {
  const [uncontrolledDockMode, setUncontrolledDockMode] = useState<ApprovalDockMode>("card");
  const currentDockMode = controlledDockMode ?? uncontrolledDockMode;

  // 窗口化历史双模式约束：DETACHED 模式或只读面板显式抑制自动已读上报
  useEffect(() => {
    if (!onMarkRead || !pane.threadId) return;
    if (shouldSuppressReadReport({ windowMode, isReadOnly: pane.capabilities.readOnly })) return;
    onMarkRead(pane.threadId);
  }, [onMarkRead, pane.capabilities.readOnly, pane.threadId, windowMode, itemsCount]);

  const updateDockMode = useCallback(
    (nextMode: ApprovalDockMode) => {
      if (controlledDockMode === undefined) setUncontrolledDockMode(nextMode);
      onDockModeChange?.(nextMode);
    },
    [controlledDockMode, onDockModeChange],
  );

  const dispatchDockEvent = useCallback(
    (event: Parameters<typeof transitionApprovalDockMode>[1]) => {
      const next = transitionApprovalDockMode(currentDockMode, event);
      if (next !== currentDockMode) updateDockMode(next);
    },
    [currentDockMode, updateDockMode],
  );

  const effectiveApprovals = pane.capabilities.canApprove && !pane.capabilities.readOnly ? approvals : [];
  const effectiveQuestions = pane.capabilities.canApprove && !pane.capabilities.readOnly ? questions : [];
  const effectiveElicitations = pane.capabilities.canApprove && !pane.capabilities.readOnly ? elicitations : [];
  const activeDock = resolveActiveDockLayer(effectiveApprovals, effectiveQuestions, null, null, effectiveElicitations, null);
  const hasActiveDock = activeDock.layer !== "none";
  const compactComposerForDock = isApprovalDockComposerCompact(currentDockMode, hasActiveDock);

  useEffect(() => {
    if (currentDockMode !== "composer-focus" || typeof document === "undefined") return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
      dispatchDockEvent("escape");
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [currentDockMode, dispatchDockEvent]);

  return {
    currentDockMode,
    updateDockMode,
    dispatchDockEvent,
    effectiveApprovals,
    effectiveQuestions,
    effectiveElicitations,
    hasActiveDock,
    compactComposerForDock,
  };
}
