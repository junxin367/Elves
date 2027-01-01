import { Button, Icon, Spinner, StateStage, cn } from "@elves/ui";
import { type MouseEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CopyImageResult } from "../../engines/markdown";
import { useImageContextMenu } from "../media";
import { InstanceBackendIcon } from "../shell/ShellIcons";
import type { ConversationPaneProps } from "./conversationPaneTypes";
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
 * 会话内容统一加载占位（主会话、侧边会话与子智能体共用）：
 * 用户要求（2026-12-22）：子代理与侧边会话内容加载效果均对齐主会话基线（6072e9be6 assets/harness/features/conversation/history.js:809-832），
 * 统一渲染 4:6 线居中 13px 星轨彗星 +「正在加载最新消息…」，不使用骨架屏（覆盖首读无缓存与缺失重查态）。
 */
export function ConversationLoadingPlaceholder() {
  return (
    <StateStage data-role="ui-state-stage" className="h-full min-h-[220px] items-center">
      <div
        role="status"
        className="empty-conversation inline-flex items-center justify-center gap-1.5 p-4 text-center text-[length:var(--font-size,14px)] text-muted"
      >
        <span
          aria-hidden="true"
          className="spinner inline-flex h-[13px] w-[13px] shrink-0 items-center justify-center text-[color:var(--accent-solid,var(--primary-bg))]"
        >
          <Spinner size={13} />
        </span>
        <span> 正在加载最新消息…</span>
      </div>
    </StateStage>
  );
}

/**
 * 新建会话欢迎舞台（独立于实时编辑区高度变化）：
 * 用户要求（2026-12-23）：新建会话提示信息位置必须固定，不受下方编辑区高度变化（项目/实例栏换行、添加附件、多行输入、横幅显隐）
 * 及切换实例说明文案换行（如手机窄屏下 Antigravity 2 行说明）影响。
 * 实现约定：
 * - 外层 `.new-chat-welcome-stage` 保持 `h-full overflow-hidden`，避免编辑区极高时触发虚假滚动条或透出在透明编辑区边距后方；
 * - 内层高度取 `stageTop -> .conversation-pane bottom` 的跨度减去单行空编辑区基准预留高（CSS `--new-chat-welcome-dock-reserve`），
 *   与 `workspace-app.css` 同步维护基准值（`--new-chat-welcome-top-offset` 固定标题顶边，避免 2 行说明顶偏标题）；
 * - 工作区切页（`hidden + inert`）时矩形高度为 0，跳过写入以防切回闪跳。
 */
export function NewChatWelcomeStage({ title, lead, note }: { readonly title: string; readonly lead: string; readonly note: string }) {
  const stageRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const stageEl = stageRef.current;
    const paneEl = stageEl?.closest?.(".conversation-pane");
    if (!stageEl || !paneEl || typeof paneEl.getBoundingClientRect !== "function") return;

    const syncStageHeight = () => {
      const paneRect = paneEl.getBoundingClientRect();
      const stageRect = stageEl.getBoundingClientRect();
      if (paneRect.height <= 0 || stageRect.width <= 0) return;
      const reserveRaw = typeof getComputedStyle === "function" ? getComputedStyle(stageEl).getPropertyValue("--new-chat-welcome-dock-reserve") : "";
      const parsedReserve = Number.parseFloat(reserveRaw);
      const reservePx = Number.isFinite(parsedReserve) ? parsedReserve : 0;
      const availablePx = Math.max(0, Math.round(paneRect.bottom - stageRect.top - reservePx));
      stageEl.style.setProperty("--new-chat-welcome-stage-height", `${availablePx}px`);
    };

    syncStageHeight();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(syncStageHeight);
    observer.observe(paneEl);
    return () => {
      observer.disconnect();
    };
  }, []);

  return (
    <div ref={stageRef} data-role="new-chat-welcome-stage" className="new-chat-welcome-stage relative h-full min-h-0 w-full overflow-hidden">
      <div data-role="ui-state-stage" className="ui-state-stage flex w-full shrink-0 flex-col items-center">
        <div aria-hidden="true" className="new-chat-welcome-stage-spacer w-full shrink-0" />
        {/* 对齐 6072e9be6 conversation.css:14,473-474：保留浏览器默认 h1/p 垂直间距与 normal 行高，并随外层 --content-padding-start/end 居中。 */}
        <div className="welcome mx-auto w-full max-w-[520px] shrink-0 text-center text-muted">
          <h1 className="mt-0 mb-[0.67em] text-[2rem] max-[760px]:text-[1.71429rem] [line-height:normal] font-medium text-fg">{title}</h1>
          <p className="my-[1em] text-[length:var(--font-size,14px)] [line-height:normal] text-muted">{lead}</p>
          <small className="inline text-[0.85714rem] [line-height:normal] text-muted">{note}</small>
        </div>
      </div>
    </div>
  );
}

/**
 * S5 会话区无框默认空态/欢迎页/统一加载态/缺失占位/历史加载失败态（对齐 6072e9be6:selection-state.js & history.js:809-832）：
 * - 主会话、侧边与子智能体首读无缓存加载期及缺失重查期均渲染居中 13px 星轨彗星 +「正在加载最新消息…」，不误显“此会话暂无消息。”且不用骨架屏；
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
      return <ConversationLoadingPlaceholder />;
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

  // 用户要求（2026-12-22）：主会话、侧边会话与子智能体首读无缓存均对齐基线 history.js:809-832
  // （4:6 居中 13px 星轨彗星 +「正在加载最新消息…」），不使用骨架屏且不误显空会话。
  if (historyLoading || (historyInitialized === false && Boolean(pane.threadId) && !creating)) {
    return <ConversationLoadingPlaceholder />;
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

  const backendLabel = pane.backend === "claude" ? "Claude" : pane.backend === "antigravity" ? "Antigravity" : "Codex";
  // 用户要求（2026-12-23）：Codex、Claude、Antigravity 三个实例的新建会话提示描述统一模板，不再为 Codex 设置独立文案或给 Antigravity 额外拼接协议说明。
  return (
    <NewChatWelcomeStage title={`开始 ${backendLabel} 会话`} lead="选择项目，输入消息开始工作。" note={`消息、工具和上下文由所选 ${backendLabel} 实例处理。`} />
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
                  // 用户要求（2026-12-22）：已发送消息中的看图缩略图去除 hover 透明度变化，仅保留手型光标与键盘焦点环。
                  className="message-image image-view-entry elves-focus-ring block h-20 w-20 flex-none cursor-pointer overflow-hidden rounded-[8px] border border-line bg-side p-0 max-[760px]:h-[50px] max-[760px]:w-[50px]"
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

// 用户要求（2026-12-24）：PC 右侧标签页与手机/Android 整页均保留 36px 子智能体元信息条（透明底、padding 6px 14px、左侧 16px 实例品牌图标与「模型 · 思考深度」），右侧原「只读子智能体」位置改为显示智能体执行时间（无时间证据时不渲染）。
export function SubagentMetaHeader({
  backend,
  instanceId,
  modelId,
  modelLabel,
  effortLabel,
  durationLabel,
}: {
  readonly backend: ConversationBackend;
  readonly instanceId?: string;
  readonly modelId?: string;
  readonly modelLabel: string;
  readonly effortLabel: string;
  readonly durationLabel?: string | null;
}) {
  const trimmedModelLabel = modelLabel.trim();
  const trimmedModelId = (modelId ?? "").trim() || trimmedModelLabel;
  const trimmedEffortLabel = effortLabel.trim();
  const trimmedDuration = typeof durationLabel === "string" ? durationLabel.trim() : "";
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
        <InstanceBackendIcon backend={backend} instanceId={instanceId} size={16} className="h-full w-full" />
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
      {trimmedDuration ? (
        <span
          data-role="subagent-meta-duration"
          title="执行时间"
          aria-label={`执行时间：${trimmedDuration}`}
          className="related-session-duration ml-auto inline-flex shrink-0 items-center font-mono text-[length:var(--menu-description-font-size,0.78571rem)] leading-[1.3] whitespace-nowrap text-muted tabular-nums"
        >
          {trimmedDuration}
        </span>
      ) : null}
    </header>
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

// 停靠区、目标控制、滚动与跳转 Hook 均不消费正文 items，传空数组避免长生命周期回调经 props 共享 Context 钉死已淘汰会话正文（OPT-052）。
const EMPTY_DOCK_TRANSCRIPT_ITEMS: ConversationPaneProps["items"] = [];

export function usePanePropsWithoutItems<P extends { readonly items: ConversationPaneProps["items"] }>(props: P): P {
  return useMemo(() => ({ ...props, items: EMPTY_DOCK_TRANSCRIPT_ITEMS }), [props]);
}

export function usePaneEffectiveStageProps<P extends { readonly items: ConversationPaneProps["items"] }>(
  props: P,
  propsWithoutItems: P,
  onAutoFollowChange: (nextAutoFollow: boolean) => void,
  onExpandComposerAtBottom: () => void,
) {
  const effectiveStageProps = useMemo<P>(
    () => ({ ...props, onAutoFollowChange, onExpandComposerAtBottom }),
    [onAutoFollowChange, onExpandComposerAtBottom, props],
  );
  const effectiveDockStageProps = useMemo<P>(
    () => ({ ...propsWithoutItems, onAutoFollowChange, onExpandComposerAtBottom }),
    [onAutoFollowChange, onExpandComposerAtBottom, propsWithoutItems],
  );
  return { effectiveStageProps, effectiveDockStageProps };
}
