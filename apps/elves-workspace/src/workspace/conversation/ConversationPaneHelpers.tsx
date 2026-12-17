import {
  Badge,
  Button,
  COMPACT_CONTEXT_MENU_MIN_WIDTH,
  ContextMenu,
  type ContextMenuItem,
  type ContextMenuPoint,
  Icon,
  Spinner,
  StateStage,
  cn,
  showToast,
} from "@elves/ui";
import { type MouseEvent, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type CopyImageResult, type MediaPreviewTarget, copyImageElementToClipboard } from "../../engines/markdown";
import {
  type ActivityStepItem,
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
  resolveImageViewSummaryLabel,
  shouldSuppressReadReport,
  transitionApprovalDockMode,
} from "./conversationModel";
import type { VideoPreviewTarget } from "./conversationPaneTypes";

/**
 * S5 会话区无框默认空态/欢迎页/历史加载失败态（对齐 6072e9be6:selection-state.js & history-view.js & history.js）：
 * - 移除多余带边框居中卡片“开始新的对话”；
 * - 欢迎页（新建/未选会话）、空会话（“此会话暂无消息。”）与加载失败态（无框 errorCircle + 提示 + 重试）均直接无框排版于 StateStage 4/6 线。
 */
export function ConversationDefaultEmptyState({
  pane,
  creating,
  historyError,
  onRetryHistory,
}: {
  readonly pane: ConversationPaneIdentity;
  readonly creating: boolean;
  readonly historyError?: string | null;
  readonly onRetryHistory?: () => void;
}) {
  if (historyError) {
    return (
      <StateStage data-role="ui-state-stage" className="h-full min-h-[220px] items-center">
        {/* 用户要求错误/缺省图标不再在顶部独占一行，改为与错误文案同行对齐（图标按 1.55em 首行行高垂直居中），重试按钮居中在下方。 */}
        <div role="alert" data-role="conversation-history-error" className="mx-auto flex max-w-[440px] flex-col items-center gap-2.5 text-center">
          <div data-slot="history-error-head" className="inline-flex max-w-[420px] items-start justify-center gap-2 text-left">
            <span aria-hidden="true" className="inline-flex h-[1.55em] shrink-0 items-center justify-center text-danger-text">
              <Icon name="errorCircle" size={18} />
            </span>
            <p className="m-0 text-[length:var(--font-size,14px)] leading-[1.55] text-fg-secondary select-text">{historyError}</p>
          </div>
          {onRetryHistory ? (
            <Button variant="text" size="sm" onClick={onRetryHistory}>
              重试
            </Button>
          ) : null}
        </div>
      </StateStage>
    );
  }

  if (pane.paneKind === "subagent") {
    return (
      <StateStage data-role="ui-state-stage" className="h-full min-h-[220px] items-center">
        <div className="empty-conversation px-4 text-center text-[length:var(--font-size,14px)] text-muted">子智能体暂无输出记录。</div>
      </StateStage>
    );
  }

  if (pane.threadId && !creating) {
    return (
      <StateStage data-role="ui-state-stage" className="h-full min-h-[220px] items-center">
        <div className="empty-conversation px-4 text-center text-[length:var(--font-size,14px)] text-muted">此会话暂无消息。</div>
      </StateStage>
    );
  }

  const copy =
    pane.backend === "claude"
      ? {
          title: "开始 Claude 会话",
          lead: "选择项目，输入消息开始工作。",
          note: "消息、工具和上下文由所选 Claude 实例处理。",
        }
      : pane.backend === "antigravity"
        ? {
            title: "开始 Antigravity 会话",
            lead: "选择项目，输入消息开始工作。",
            note: "消息、工具和上下文经官方 ACP 协议由所选 Antigravity 实例处理。",
          }
        : {
            title: "继续本机的工作",
            lead: "选择左侧会话，发送会话。",
            note: "消息、审批和执行状态与 Codex 桌面共享。",
          };

  return (
    <StateStage data-role="ui-state-stage" className="h-full min-h-[220px] items-center">
      {/* 对齐 6072e9be6 conversation.css:14,473-474：保留浏览器默认 h1/p 垂直间距与 normal 行高，并随外层 --content-padding-start/end 居中。 */}
      <div className="welcome mx-auto max-w-[520px] text-center text-muted">
        <h1 className="mt-0 mb-[0.67em] text-[2rem] max-[760px]:text-[1.71429rem] [line-height:normal] font-medium text-fg">{copy.title}</h1>
        <p className="my-[1em] text-[length:var(--font-size,14px)] [line-height:normal] text-muted">{copy.lead}</p>
        <small className="inline text-[0.85714rem] [line-height:normal] text-muted">{copy.note}</small>
      </div>
    </StateStage>
  );
}

/**
 * 共享命令执行单卡片（对齐 6072e9be6:features/messages/items.js & conversation.css）：
 * 由 ActivityGroup 与 ToolCallDetailCard 共同复用，提供单一 .command-shell 卡片 + Shell 顶栏 + 自动折行（wrapText）+ 一键复制（copy）。
 */
export function CommandShellBlock({
  commandText,
  outputText,
  outputPreview,
  outputDeferred = false,
  outputDataRole,
  onHydrate,
  className,
}: {
  readonly commandText: string;
  readonly outputText: string;
  readonly outputPreview?: string;
  readonly outputDeferred?: boolean;
  readonly outputDataRole?: string;
  readonly onHydrate?: () => void | Promise<void>;
  readonly className?: string;
}) {
  const [wrapped, setWrapped] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const content = [commandText ? `$ ${commandText}` : "", outputText || outputPreview || ""].filter(Boolean).join("\n");
    if (!content) return;
    try {
      if (typeof globalThis.navigator?.clipboard?.writeText === "function") {
        await globalThis.navigator.clipboard.writeText(content);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }
    } catch {
      // 忽略剪贴板权限拒绝
    }
  };

  return (
    <div className={cn("command-shell overflow-hidden rounded-[10px] border border-line bg-code text-fg select-text", className)}>
      <div className="command-shell-title flex items-center justify-between gap-2 border-b border-line px-3 py-1.5 text-[length:var(--menu-description-font-size,11px)] text-muted select-none [-webkit-user-select:none]">
        <span className="font-medium">{outputDeferred && !outputText ? "Shell · 延迟输出" : "Shell"}</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label={wrapped ? "取消自动换行" : "自动换行"}
            aria-pressed={wrapped}
            onClick={() => setWrapped(prev => !prev)}
            className={cn(
              "elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg",
              wrapped && "bg-hover text-fg",
            )}
          >
            {/* 对齐 6072e9be6 conversation.css:821：命令输出工具栏图标固定 16px。 */}
            <Icon name="wrapText" size={16} />
          </button>
          <button
            type="button"
            aria-label={copied ? "已复制命令与输出" : "复制命令与输出"}
            onClick={() => void handleCopy()}
            className="elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg"
          >
            {/* 对齐 6072e9be6 conversation.css:821：命令输出复制图标固定 16px。 */}
            <Icon name={copied ? "check" : "copy"} size={16} />
          </button>
        </div>
      </div>

      <pre
        data-role={outputDataRole}
        className={cn(
          "tool-output command-output m-0 max-h-72 overflow-auto px-3 py-2 font-mono text-[length:var(--code-font-size,12px)] leading-[1.45] text-fg-secondary select-text",
          wrapped ? "whitespace-pre-wrap break-all" : "whitespace-pre",
        )}
      >
        <code>
          {commandText ? <span className="command-prompt font-semibold text-fg">$ {commandText}</span> : null}
          {outputText ? `${commandText ? "\n" : ""}${outputText}` : ""}
        </code>
      </pre>

      {!outputText && outputDeferred && onHydrate ? (
        <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-1.5 text-[length:var(--menu-description-font-size,11px)]">
          <span className="truncate font-mono text-muted select-text">{outputPreview || "完整输出已按需延迟加载"}</span>
          <button
            type="button"
            aria-label="加载完整输出"
            onClick={() => void onHydrate()}
            className="elves-focus-ring shrink-0 cursor-pointer rounded-[6px] border border-line bg-transparent px-2 py-0.5 text-accent-text select-none hover:bg-hover"
          >
            加载完整输出
          </button>
        </div>
      ) : null}
    </div>
  );
}

interface ImageViewEntry {
  readonly id: string;
  readonly url: string;
  readonly alt: string;
  readonly pathLabel: string;
}

function collectImageViewEntries(steps: readonly ActivityStepItem[]): readonly ImageViewEntry[] {
  const out: ImageViewEntry[] = [];
  for (const step of steps) {
    if (Array.isArray(step.remoteImages) && step.remoteImages.length > 0) {
      step.remoteImages.forEach((raw, idx) => {
        const rec = raw as Record<string, unknown>;
        const url = String(rec.url || rec.dataUrl || rec.src || "").trim();
        const name = String(rec.name || rec.alt || rec.source || step.title || "查看的图像").trim();
        out.push({ id: `${step.id}-r-${idx}`, url, alt: name, pathLabel: String(rec.source || name) });
      });
      continue;
    }
    if (step.imageUrl) {
      out.push({ id: `${step.id}-u`, url: step.imageUrl, alt: step.title || "查看的图像", pathLabel: step.source || step.title || "" });
      continue;
    }
    if (Array.isArray(step.imagePaths) && step.imagePaths.length > 0) {
      step.imagePaths.forEach((pathItem, idx) => {
        out.push({ id: `${step.id}-p-${idx}`, url: "", alt: pathItem, pathLabel: pathItem });
      });
    }
  }
  return out;
}

/**
 * I-08：活动流内 imageView 图像查看步骤卡片（对齐 6072e9be6:features/messages/activity.js & items.js）：
 * - 默认展开，展示 80×80（手机 50×50）横向缩略图条；
 * - 左键点击走 onOpenMediaImage 放大灯箱，右键弹出“复制图片”菜单并阻断外层消息菜单劫持。
 */
export function ImageViewGroupBlock({
  steps,
  onOpenMediaImage,
  onCopyImageStatus,
}: {
  readonly steps: readonly ActivityStepItem[];
  readonly onOpenMediaImage?: (asset: TranscriptMediaAsset, allMedia: readonly TranscriptMediaAsset[]) => void;
  readonly onCopyImageStatus?: (result: CopyImageResult) => void;
}) {
  const [open, setOpen] = useState(true);
  const [imgMenu, setImgMenu] = useState<{ open: boolean; point: ContextMenuPoint; target: HTMLImageElement | null }>({
    open: false,
    point: { x: 0, y: 0 },
    target: null,
  });

  const running = steps.some(step => step.status === "running" || step.status === "inProgress");
  const failed = !running && steps.some(step => step.status === "failed");
  const entries = useMemo(() => collectImageViewEntries(steps), [steps]);
  const mediaAssets = useMemo<readonly TranscriptMediaAsset[]>(
    () =>
      entries
        .filter(entry => Boolean(entry.url))
        .map(entry => ({
          id: entry.id,
          kind: "image" as const,
          url: entry.url,
          alt: entry.alt,
          source: entry.pathLabel,
        })),
    [entries],
  );

  const imageMenuItems = useMemo<readonly ContextMenuItem[]>(
    () => [
      {
        id: "copy-image",
        label: "复制图片",
        icon: <Icon name="copy" size="1em" />,
        onSelect: () => {
          const img = imgMenu.target;
          if (!img) return;
          void copyImageElementToClipboard(img).then(res => {
            if (onCopyImageStatus) onCopyImageStatus(res);
            else showToast(res.message, { variant: res.ok ? "default" : "danger" });
          });
        },
      },
    ],
    [imgMenu.target, onCopyImageStatus],
  );

  return (
    <details open={open} className="tool-item image-view-item rounded-[8px] text-fg">
      <summary
        onClick={event => {
          event.preventDefault();
          setOpen(prev => !prev);
        }}
        className="flex cursor-pointer list-none items-center gap-1.5 rounded-[8px] px-1.5 py-1 text-[length:var(--control-font-size-md,13px)] leading-[1.45] text-fg-secondary select-none [-webkit-user-select:none] hover:bg-hover/60 [&::-webkit-details-marker]:hidden"
      >
        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-muted" aria-hidden="true">
          {/* 对齐 6072e9be6 conversation.css:927,931：图像查看运行态 Spinner 12px，失败/常规图标 16px。 */}
          {running ? (
            <Spinner size={12} data-icon="sessionActive" />
          ) : failed ? (
            <Icon name="toolFailed" size={16} className="text-danger-text" />
          ) : (
            <Icon name="image" size={16} />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate">{resolveImageViewSummaryLabel(steps)}</span>
        {/* 对齐 6072e9be6 conversation.css:932：图像查看折叠箭头固定 12px。 */}
        <Icon name="chevronDown" size={12} className={cn("shrink-0 text-muted transition-transform duration-150", !open && "-rotate-90")} />
      </summary>

      {open ? (
        <div className="tool-body image-view-body mt-1 ml-2 flex flex-nowrap items-start gap-2 overflow-x-auto border-l border-line pl-3 pb-1 [scrollbar-width:thin]">
          {entries.length === 0 ? (
            <span className="text-[length:var(--control-font-size-sm,12px)] text-muted select-text">{running ? "正在读取图像…" : "无可用图像预览"}</span>
          ) : (
            entries.map(entry => {
              if (!entry.url) {
                return (
                  <span
                    key={entry.id}
                    className="inline-flex items-center gap-1 rounded-[8px] border border-line bg-side px-2.5 py-1 font-mono text-[length:var(--control-font-size-sm,12px)] text-fg-secondary select-text"
                  >
                    <Icon name="image" size={13} className="text-muted" />
                    <span className="max-w-[220px] truncate">{entry.pathLabel}</span>
                  </span>
                );
              }
              const asset = mediaAssets.find(m => m.id === entry.id);
              return (
                <button
                  key={entry.id}
                  type="button"
                  data-role="image-view-thumb"
                  aria-label={`预览图像：${entry.alt}`}
                  onClick={() => {
                    if (asset) onOpenMediaImage?.(asset, mediaAssets);
                  }}
                  onContextMenu={(event: MouseEvent<HTMLButtonElement>) => {
                    const imgEl = event.currentTarget.querySelector("img");
                    if (!imgEl) return;
                    event.preventDefault();
                    event.stopPropagation();
                    setImgMenu({ open: true, point: { x: event.clientX, y: event.clientY }, target: imgEl });
                  }}
                  className="message-image image-view-entry elves-focus-ring block h-20 w-20 flex-none cursor-pointer overflow-hidden rounded-[8px] border border-line bg-side p-0 transition-opacity hover:opacity-90 max-[760px]:h-[50px] max-[760px]:w-[50px]"
                >
                  <img src={entry.url} alt={entry.alt} loading="lazy" decoding="async" className="h-full w-full object-cover" />
                </button>
              );
            })
          )}
        </div>
      ) : null}

      <ContextMenu
        open={imgMenu.open}
        anchorPoint={imgMenu.point}
        items={imageMenuItems}
        minWidth={COMPACT_CONTEXT_MENU_MIN_WIDTH}
        ariaLabel="图片操作菜单"
        onOpenChange={nextOpen => setImgMenu(prev => ({ ...prev, open: nextOpen }))}
      />
    </details>
  );
}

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
    <div data-role="unknown-receipts-banner" className="flex w-full flex-col gap-1.5 py-2">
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
  threadId,
  bindingEpoch,
  onJumpToMessage,
  onJumpToQuoteSource,
  onOpenVideo,
}: {
  readonly transcriptHostRef: RefObject<HTMLDivElement | null>;
  readonly threadId: string | null;
  readonly bindingEpoch: number;
  readonly onJumpToMessage?: (messageId: string, entry?: UserMessageNavEntry) => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onOpenVideo?: (target: VideoPreviewTarget) => void;
}) {
  const [leftGutterPx, setLeftGutterPx] = useState(0);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [lightboxState, setLightboxState] = useState<{
    open: boolean;
    src: string;
    alt: string;
    items: readonly TranscriptMediaAsset[];
    activeIndex: number;
    isFlowchart: boolean;
  }>({
    open: false,
    src: "",
    alt: "",
    items: [],
    activeIndex: 0,
    isFlowchart: false,
  });
  const [videoLightboxState, setVideoLightboxState] = useState<{
    open: boolean;
    src: string;
    poster?: string;
    title: string;
  }>({
    open: false,
    src: "",
    poster: undefined,
    title: "",
  });

  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 用户要求（I-07 / V-02）：切换会话 threadId 或 bindingEpoch 时自动关闭当前打开的图片/视频灯箱，避免跨会话残留预览
  useEffect(() => {
    setLightboxState(prev => (prev.open ? { ...prev, open: false } : prev));
    setVideoLightboxState(prev => (prev.open ? { ...prev, open: false } : prev));
  }, [threadId, bindingEpoch]);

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
    setLightboxState({ open: true, src: asset.url, alt: asset.alt || "预览图片", items: images, activeIndex: idx, isFlowchart: false });
  }, []);

  const handlePreviewMarkdownMedia = useCallback((target: MediaPreviewTarget) => {
    if (!target.src) return;
    const item: TranscriptMediaAsset = { id: target.src, kind: "image", url: target.src, alt: target.alt || "预览图片" };
    setLightboxState({
      open: true,
      src: target.src,
      alt: target.alt || "预览图片",
      items: [item],
      activeIndex: 0,
      isFlowchart: target.kind === "mermaid",
    });
  }, []);

  const handlePreviewAttachmentImage = useCallback((attachment: ComposerAttachmentRef) => {
    if (!attachment.previewUrl) return;
    const item: TranscriptMediaAsset = { id: attachment.id, kind: "image", url: attachment.previewUrl, alt: attachment.name };
    setLightboxState({ open: true, src: attachment.previewUrl, alt: attachment.name, items: [item], activeIndex: 0, isFlowchart: false });
  }, []);

  const handlePreviewVideo = useCallback(
    (target: VideoPreviewTarget) => {
      if (!target.src) return;
      if (onOpenVideo) {
        onOpenVideo(target);
        return;
      }
      setVideoLightboxState({
        open: true,
        src: target.src,
        poster: target.poster,
        title: target.title || "视频预览",
      });
    },
    [onOpenVideo],
  );

  const handleOpenMediaVideo = useCallback(
    (asset: TranscriptMediaAsset) => {
      if (!asset.url) return;
      handlePreviewVideo({
        src: asset.url,
        poster: asset.posterUrl,
        title: asset.name || asset.alt || "视频附件",
      });
    },
    [handlePreviewVideo],
  );

  const closeVideoLightbox = useCallback(() => {
    setVideoLightboxState(prev => (prev.open ? { ...prev, open: false } : prev));
  }, []);

  return {
    leftGutterPx,
    highlightedMessageId,
    lightboxState,
    setLightboxState,
    videoLightboxState,
    closeVideoLightbox,
    handleJumpToMessage,
    handleJumpToQuoteSource,
    handleOpenMediaImage,
    handlePreviewMarkdownMedia,
    handlePreviewAttachmentImage,
    handlePreviewVideo,
    handleOpenMediaVideo,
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
  requestOrder,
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
  readonly requestOrder?: readonly string[];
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
  const activeDock = resolveActiveDockLayer(effectiveApprovals, effectiveQuestions, null, null, effectiveElicitations, null, { requestOrder });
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
