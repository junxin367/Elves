import { Button, Icon, Spinner, StateStage, cn } from "@elves/ui";
import { type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CopyImageResult } from "../../engines/markdown";
import { useImageContextMenu } from "../media";
import { type PromptEditorApprovalElement, blurPromptForApproval, isUserInitiatedCompactFocus } from "./ComposerBanners";
import {
  APPROVAL_OUTSIDE_EXEMPT_SELECTOR,
  attachApprovalComposerFocusListeners,
  createApprovalComposerFocusOverlayDescriptor,
  focusPromptEditorWithGuard,
  isApprovalOutsideClickExempt,
  resizePromptEditorInput,
  shouldRestoreApprovalFromMessageClick,
} from "./ConversationDockStage";
import {
  type MissingThreadState,
  buildAttachmentVideoPreviewTarget,
  canTriggerPaneReachedBottomRead,
  collectImageViewEntries,
  estimateVirtualTurnScrollTop,
  executeMissingThreadRecheck,
  notifyCopyImageStatus,
  resolveHistoryErrorTitle,
  scrollTranscriptToVirtualTurn,
  shouldAllowSvgInLightbox,
  useConversationPaneInteractions,
} from "./ConversationPaneScrollHelpers";
import {
  type ActivityStepItem,
  type ApprovalDockMode,
  type ApprovalRequestItem,
  type ConversationBackend,
  type ConversationPaneIdentity,
  type ElicitationRequestItem,
  type QuestionRequestItem,
  REASONING_EFFORT_FIELD_LABEL,
  type TranscriptItem,
  type TranscriptMediaAsset,
  type TranscriptWindowMode,
  isApprovalDockComposerCompact,
  resolveActiveDockLayer,
  resolveImageViewSummaryLabel,
  transitionApprovalDockMode,
} from "./conversationModel";

export {
  APPROVAL_OUTSIDE_EXEMPT_SELECTOR,
  blurPromptForApproval,
  buildAttachmentVideoPreviewTarget,
  canTriggerPaneReachedBottomRead,
  createApprovalComposerFocusOverlayDescriptor,
  estimateVirtualTurnScrollTop,
  executeMissingThreadRecheck,
  focusPromptEditorWithGuard,
  isApprovalOutsideClickExempt,
  isUserInitiatedCompactFocus,
  notifyCopyImageStatus,
  resizePromptEditorInput,
  resolveHistoryErrorTitle,
  scrollTranscriptToVirtualTurn,
  shouldAllowSvgInLightbox,
  shouldRestoreApprovalFromMessageClick,
  useConversationPaneInteractions,
};
export type { MissingThreadState, PromptEditorApprovalElement };

/**
 * 按 6072e9be6 恢复（LP-0551）：旧位置 assets/harness/features/conversation/conversation-pane.js:267-284
 * 遵循 DESIGN.md 第 28 / 101 / 102 条：首读无缓存时仅渲染纯结构骨架屏（顶部起排，不放 StateStage 4/6 线），
 * 绝不叠加“正在加载最新消息…”文字或 Harness 启动过渡提示。
 */
export function ConversationSkeletonPlaceholder() {
  const groups: ReadonlyArray<{ readonly kind: "user" | "assistant"; readonly widths: readonly string[] }> = [
    { kind: "user", widths: ["56%", "38%"] },
    { kind: "assistant", widths: ["84%", "92%", "64%"] },
    { kind: "assistant", widths: ["84%", "92%", "64%"] },
  ];
  return (
    <div role="status" aria-label="正在载入会话内容" className="conversation-pane-skeleton mx-auto flex w-full max-w-[950px] flex-col gap-5 px-4 py-6">
      {groups.map((group, groupIdx) => (
        <div
          key={`${group.kind}-${groupIdx}`}
          className={cn("conversation-pane-skeleton-group flex flex-col gap-2.5", `is-${group.kind}`, group.kind === "user" ? "items-end" : "items-start")}
        >
          {group.widths.map((width, lineIdx) => (
            <span
              key={`${groupIdx}-${lineIdx}`}
              style={{ width }}
              className="ui-skel elves-skeleton-shimmer conversation-pane-skeleton-line block h-3.5 rounded-full bg-surface-subtle"
            />
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * S5 会话区无框默认空态/欢迎页/骨架屏/缺失占位/历史加载失败态（对齐 6072e9be6:selection-state.js & history-view.js & conversation-pane.js）：
 * - 首读无缓存加载期渲染纯结构骨架屏（LP-0551），不误显“此会话暂无消息。”；
 * - 侧边/子智能体缺失态展示专属标题+说明+“重新检查”按钮（LP-0552）；
 * - 历史加载失败区分“会话记录同步中”与“最新消息加载失败”+“重试”按钮（LP-0552）。
 */
export function ConversationDefaultEmptyState({
  pane,
  creating,
  historyLoading = false,
  historyInitialized,
  historyError,
  historyErrorCode,
  onRetryHistory,
  missingThreadError,
  missingThreadChecking = false,
  onRecheckMissingThread,
}: {
  readonly pane: ConversationPaneIdentity;
  readonly creating: boolean;
  readonly historyLoading?: boolean;
  readonly historyInitialized?: boolean;
  readonly historyError?: string | null;
  readonly historyErrorCode?: string | null;
  readonly onRetryHistory?: () => void;
  readonly missingThreadError?: string | null;
  readonly missingThreadChecking?: boolean;
  readonly onRecheckMissingThread?: () => void;
}) {
  if (missingThreadError !== undefined && missingThreadError !== null) {
    if (missingThreadChecking) {
      return <ConversationSkeletonPlaceholder />;
    }
    const missingTitle = pane.paneKind === "subagent" ? "子智能体记录不可用" : "侧边会话已关闭或不存在";
    const missingDescription = missingThreadError.trim() || "原生会话已关闭、过期或无法找到，当前标签不会影响主会话。";
    return (
      <StateStage data-role="ui-state-stage" className="h-full min-h-[220px] items-center">
        <div role="alert" data-role="conversation-missing-error" className="mx-auto flex max-w-[440px] flex-col items-center gap-2.5 text-center">
          <div className="inline-flex max-w-[420px] items-start justify-center gap-2 text-left">
            <span aria-hidden="true" className="inline-flex h-[1.55em] shrink-0 items-center justify-center text-danger-text">
              <Icon name="errorCircle" size={18} />
            </span>
            <div className="flex flex-col gap-1">
              <strong className="text-[length:var(--font-size,14px)] font-medium leading-[1.55] text-fg">{missingTitle}</strong>
              <p className="m-0 text-[length:var(--control-font-size-sm,12px)] leading-[1.55] text-fg-secondary select-text">{missingDescription}</p>
            </div>
          </div>
          {onRecheckMissingThread ? (
            <Button variant="secondary" size="sm" onClick={onRecheckMissingThread}>
              重新检查
            </Button>
          ) : null}
        </div>
      </StateStage>
    );
  }

  if (historyError) {
    const errorTitle = resolveHistoryErrorTitle(historyErrorCode);
    return (
      <StateStage data-role="ui-state-stage" className="h-full min-h-[220px] items-center">
        {/* 用户要求错误/缺省图标不再在顶部独占一行，改为与错误文案同行对齐（图标按 1.55em 首行行高垂直居中），重试按钮居中在下方。 */}
        <div role="alert" data-role="conversation-history-error" className="mx-auto flex max-w-[440px] flex-col items-center gap-2.5 text-center">
          <div data-slot="history-error-head" className="inline-flex max-w-[420px] items-start justify-center gap-2 text-left">
            <span aria-hidden="true" className="inline-flex h-[1.55em] shrink-0 items-center justify-center text-danger-text">
              <Icon name="errorCircle" size={18} />
            </span>
            <div className="flex flex-col gap-0.5">
              <strong className="text-[length:var(--font-size,14px)] font-medium leading-[1.55] text-fg">{errorTitle}</strong>
              <p className="m-0 text-[length:var(--font-size,14px)] leading-[1.55] text-fg-secondary select-text">{historyError}</p>
            </div>
          </div>
          {onRetryHistory ? (
            // 按 6072e9be6 恢复（LP-0105 C2-1148）：旧位置 assets/harness/features/conversation/history.js:818
            <Button variant="text" size="sm" aria-label="重试加载最新消息" onClick={onRetryHistory}>
              重试
            </Button>
          ) : null}
        </div>
      </StateStage>
    );
  }

  // 按 6072e9be6 恢复（LP-0566）：旧位置 assets/harness/features/conversation/history.js:809-832；
  // 选中会话尚未初始化历史（historyInitialized === false）且无消息时不误显「此会话暂无消息。」。
  if (historyLoading || (historyInitialized === false && Boolean(pane.threadId) && !creating)) {
    return <ConversationSkeletonPlaceholder />;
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
  // 按 6072e9be6 恢复（LP-0814）：旧位置 assets/harness/ui/media-menu.js:7-32
  // 活动流 imageView 缩略图统一复用 useImageContextMenu，统一 112px 紧凑宽度、键盘聚焦/回焦与多通道原图复制。
  const imageContextMenu = useImageContextMenu({
    ariaLabel: "图片操作菜单",
    onCopyStatus: onCopyImageStatus,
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

  return (
    <details open={open} className="tool-item image-view-item rounded-[8px] text-fg">
      <summary
        onClick={event => {
          event.preventDefault();
          setOpen(prev => !prev);
        }}
        // 用户要求（2026-12-18，对齐 6072e9be6 conversation.css:924）：正文看图折叠头悬停仅提亮文字色、不叠加灰底背景。
        className="flex cursor-pointer list-none items-center gap-1.5 rounded-[8px] px-1.5 py-1 text-[length:var(--control-font-size-md,13px)] leading-[1.45] text-fg-secondary select-none [-webkit-user-select:none] hover:text-fg [&::-webkit-details-marker]:hidden"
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
                  <div
                    key={entry.id}
                    title={entry.pathLabel || undefined}
                    className="image-view-entry inline-flex items-center rounded-[8px] border border-line bg-side px-2.5 py-1 text-[length:var(--control-font-size-sm,12px)] text-muted select-text"
                  >
                    <span className="image-view-placeholder">图片预览不可用</span>
                  </div>
                );
              }
              const asset = mediaAssets.find(m => m.id === entry.id);
              return (
                <button
                  key={entry.id}
                  type="button"
                  data-role="image-view-thumb"
                  title={entry.pathLabel || undefined}
                  aria-label={`预览图像：${entry.pathLabel || entry.alt}`}
                  onClick={() => {
                    if (asset) onOpenMediaImage?.(asset, mediaAssets);
                  }}
                  onContextMenu={(event: MouseEvent<HTMLButtonElement>) => {
                    const buttonEl = event.currentTarget;
                    const imgEl = buttonEl.querySelector("img");
                    if (!imgEl) return;
                    imageContextMenu.openForImage(event, () => buttonEl.querySelector("img") ?? imgEl, buttonEl);
                  }}
                  className="message-image image-view-entry elves-focus-ring block h-20 w-20 flex-none cursor-pointer overflow-hidden rounded-[8px] border border-line bg-side p-0 transition-opacity hover:opacity-90 max-[760px]:h-[50px] max-[760px]:w-[50px]"
                >
                  <img src={entry.url} alt={entry.alt || "已检查的图片"} loading="lazy" decoding="async" className="h-full w-full object-cover" />
                </button>
              );
            })
          )}
        </div>
      ) : null}

      {imageContextMenu.contextMenuNode}
    </details>
  );
}

// 按 v0.1.3 基线还原（UIP-0362）：36px 只读子智能体元信息条使用透明底、padding 6px 14px、左侧 16px 实例品牌图标与「模型 · 思考深度」次要文字，右侧无框灰字「只读子智能体」。
export function SubagentMetaHeader({
  backend,
  modelId,
  modelLabel,
  effortLabel,
}: {
  readonly backend: ConversationBackend;
  readonly modelId?: string;
  readonly modelLabel: string;
  readonly effortLabel: string;
}) {
  const trimmedModelLabel = modelLabel.trim();
  const trimmedModelId = (modelId ?? "").trim() || trimmedModelLabel;
  const trimmedEffortLabel = effortLabel.trim();
  // 用户要求（UI-004）：可见名称与无障碍/悬停文案统一称“思考深度”。
  const modelDescription = trimmedModelLabel
    ? `模型：${trimmedModelId}${trimmedModelLabel === trimmedModelId ? "" : `（${trimmedModelLabel}）`}${trimmedEffortLabel ? ` · ${REASONING_EFFORT_FIELD_LABEL}：${trimmedEffortLabel}` : ""}`
    : undefined;

  return (
    <header
      data-role="subagent-meta-bar"
      className="conversation-pane-meta flex h-9 min-h-9 shrink-0 items-center gap-2 border-b border-line bg-transparent px-[14px] py-[6px] select-none [-webkit-user-select:none]"
    >
      <span data-backend={backend} aria-hidden="true" className="thread-backend-icon flex h-4 w-4 shrink-0 items-center justify-center leading-none">
        <Icon name={backend} size={16} className="h-full w-full" />
      </span>
      {trimmedModelLabel ? (
        <span
          title={modelDescription}
          aria-label={modelDescription}
          className="related-session-model inline-flex min-w-0 flex-initial items-baseline justify-start gap-1 text-[length:var(--menu-search-font-size,0.85714rem)] text-fg-secondary"
        >
          <span className="related-session-model-name min-w-0 truncate">{trimmedModelLabel}</span>
          {trimmedEffortLabel ? (
            <span className="related-session-model-effort inline-flex shrink-0 items-baseline gap-[5px] text-muted">
              <span aria-hidden="true">·</span>
              <span>{trimmedEffortLabel}</span>
            </span>
          ) : null}
        </span>
      ) : null}
      <span className="related-session-readonly-badge ml-auto inline-flex shrink-0 items-center text-[length:var(--menu-description-font-size,0.78571rem)] leading-[1.3] whitespace-nowrap text-muted">
        只读子智能体
      </span>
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

export function useConversationDockController({
  pane,
  windowMode,
  itemsCount,
  isActiveThread = false,
  getAutoFollow,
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
  readonly isActiveThread?: boolean;
  readonly getAutoFollow?: () => boolean;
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

  // 窗口化历史双模式约束：DETACHED 模式、只读面板、无 readReceipts、滚离底部（autoFollow=false）或活跃执行中显式抑制自动已读上报；（LP-0638 按 6072e9be6 恢复）
  // 按 v0.1.3 基线还原（UIP-0304）：通过 ref 持有最新回调不列入 effect 依赖，阻断父组件重渲染触发的重复 markRead 循环。
  const onMarkReadRef = useRef(onMarkRead);
  onMarkReadRef.current = onMarkRead;
  const getAutoFollowRef = useRef(getAutoFollow);
  getAutoFollowRef.current = getAutoFollow;
  useEffect(() => {
    const report = onMarkReadRef.current;
    if (!report || !pane.threadId) return;
    const autoFollow = getAutoFollowRef.current ? getAutoFollowRef.current() : true;
    if (!canTriggerPaneReachedBottomRead({ pane, windowMode, isActiveThread, autoFollow })) return;
    report(pane.threadId);
  }, [isActiveThread, pane, windowMode, itemsCount]);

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

  // 按 6072e9be6 恢复（LP-0455）：旧位置 assets/harness/features/approvals.js:376-380
  // 只读或无远程审批权限的非子智能体面板仍须保留待处理审批/问答以展示内容与无权提示，由 ApprovalDock 以 readOnly 禁止提交并渲染提示文案。
  const allowDockDisplay = pane.paneKind !== "subagent";
  const effectiveApprovals = allowDockDisplay ? approvals : [];
  const effectiveQuestions = allowDockDisplay ? questions : [];
  const effectiveElicitations = allowDockDisplay ? elicitations : [];
  const activeDock = resolveActiveDockLayer(effectiveApprovals, effectiveQuestions, null, null, effectiveElicitations, null, { requestOrder });
  const hasActiveDock = activeDock.layer !== "none";
  const compactComposerForDock = isApprovalDockComposerCompact(currentDockMode, hasActiveDock);

  const resolvePanePromptEl = useCallback((): PromptEditorApprovalElement | null => {
    if (typeof document === "undefined") return null;
    const active = document.activeElement as HTMLElement | null;
    if (active?.closest?.(".composer")) return active as unknown as PromptEditorApprovalElement;
    return (
      (document.querySelector<HTMLElement>('.composer .prompt-editor, .composer [data-role="prompt-textarea"]') as unknown as PromptEditorApprovalElement) ??
      null
    );
  }, []);

  const restoreComposerFocusToCard = useCallback(() => {
    if (!hasActiveDock || currentDockMode !== "composer-focus") return;
    blurPromptForApproval(resolvePanePromptEl());
    updateDockMode("card");
  }, [currentDockMode, hasActiveDock, resolvePanePromptEl, updateDockMode]);

  useEffect(() => {
    if (hasActiveDock && currentDockMode === "composer-focus" && pane.capabilities.readOnly) {
      updateDockMode("card");
    }
  }, [currentDockMode, hasActiveDock, pane.capabilities.readOnly, updateDockMode]);

  useEffect(() => {
    if (!hasActiveDock || currentDockMode !== "composer-focus") return;
    return attachApprovalComposerFocusListeners({
      paneId: pane.paneId,
      isOpen: () => hasActiveDock && currentDockMode === "composer-focus",
      getPromptElement: resolvePanePromptEl,
      onRestoreCard: () => updateDockMode("card"),
    });
  }, [currentDockMode, hasActiveDock, pane.paneId, resolvePanePromptEl, updateDockMode]);

  return {
    currentDockMode,
    updateDockMode,
    dispatchDockEvent,
    effectiveApprovals,
    effectiveQuestions,
    effectiveElicitations,
    hasActiveDock,
    compactComposerForDock,
    onSubmittedCleared: restoreComposerFocusToCard,
    onHidden: restoreComposerFocusToCard,
  };
}
