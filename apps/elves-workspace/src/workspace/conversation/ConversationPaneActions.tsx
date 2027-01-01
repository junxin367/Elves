import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { canForkOrRewind } from "../../../../../assets/harness/core/action-guards.js";
import { describeMessageObject } from "../../../../../assets/harness/core/object-capabilities.js";
import { BOTTOM_SNAP_THRESHOLD_PX, type ScrollAnchorController } from "../../engines/virtual";
import { getMainConversationPane } from "../../protocol/core/pane-registry";
import { scheduleReadingPosition } from "../../protocol/session/thread-cache";
import { messageActionState } from "../../protocol/messages/message-actions";
import { buildReceiptTargetKey, useReceiptStore } from "../../stores/receiptStore";
import { useThreadStructure } from "../../stores/threadStructure";
import { focusPromptEditorWithGuard, resizePromptEditorInput } from "./ConversationDockStage";
import {
  canTriggerPaneReachedBottomRead,
  isApprovalOutsideClickExempt,
  scrollTranscriptToVirtualTurn,
  useConversationDockController,
} from "./ConversationPaneHelpers";
import type { ConversationPaneProps, PaneMessageRowProps } from "./ConversationPaneParts";
import type { TranscriptItem } from "./conversationModel";
import {
  type ActivityToggleSource,
  type ComposerScrollController,
  type ResolvePaneMessageActionsInput,
  type ShouldDetachAutoFollowOnOuterActivityToggleInput,
  buildFirstGapItemIdByTurn,
  collectConversationPinnedItemIds,
  collectTurnsWithHistoryGap,
  computeSettledTranscriptItemIds,
  createComposerScrollController,
  detachAutoFollowBeforeScrollNavigate,
  filterVisibleTranscriptItems,
  findLastEditableUserMessageId,
  findLastVisibleTurnId,
  isPaneAllowForkEnabled,
  reconcileOuterActivityToggleScrollDetach,
  resolveEffectiveEditableTarget,
  shouldDetachAutoFollowOnOuterActivityToggle,
  shouldSuppressPaneAutoRead,
} from "./conversationPaneModel";
import type { PromptSubmitPayload } from "./PromptComposer";
import {
  applyMobileComposerRevealStyle,
  canMobileComposerCollapseNow,
  readLiveMobileComposerReveal,
  resolveComposerInputNaturalHeight,
} from "./useMobileComposerScroll";
import type { ConversationMessageActionCapabilities } from "./UserMessageLayers";

export {
  type ActivityToggleSource,
  type ResolvePaneMessageActionsInput,
  type ShouldDetachAutoFollowOnOuterActivityToggleInput,
  shouldDetachAutoFollowOnOuterActivityToggle,
};

/**
 * 按 6072e9be6 恢复（LP-0193）：旧位置 assets/harness/features/conversation/history-view.js:684-733
 * 向 messageActionState -> describeMessageObject 真实透传完整能力与运行态上下文
 * （三后端、capabilities、只读、连接态、busy/stopping/pending/compacting、hasPendingRequests、全盘编辑互斥、侧边/子智能体、turnInProgress），
 * 杜绝视图层手写大布尔架空单源裁决。
 */
export function resolvePaneMessageActions(input: ResolvePaneMessageActionsInput): ConversationMessageActionCapabilities {
  const {
    item,
    pane,
    connected = true,
    isRunning = false,
    busy = false,
    stopping = false,
    pending = false,
    compacting = false,
    hasPendingRequests = false,
    editingMessage = false,
    editingQueuedMessage = false,
    isLastUserMessage,
    isLastVisibleTurn = true,
    threadCapabilities = null,
    messageEditReady,
    editableMessage,
    itemEditable,
    threadRequestsCount = 0,
    forkHistorySupported,
    forkSupported: explicitForkSupported,
    hasEditHandler = false,
    hasForkHandler = false,
    describeMessage = describeMessageObject,
    evaluateForkGuard = canForkOrRewind,
  } = input;

  const isUser = item.role === "user";
  const isPendingSteering = isUser && item.pendingSteering === true;
  const isNativeQuestionToolReply = isUser && (item.questionReplySource === "claude" || item.questionReplySource === "antigravity");
  const isAntigravity = pane.backend === "antigravity";
  const hasCopyableContent = Boolean(item.text || (item.questionReplies && item.questionReplies.length > 0) || item.errorMessage || item.errorPayload?.message);
  // editSupported 仅表达面板/后端级支持，不提前折入 busy/stopping/hasPendingRequests 等运行态，由 describeMessageObject 独立裁决并产出精准禁用原因。
  // 按 6072e9be6 恢复（LP-0632 / LP-0287）：旧位置 assets/harness/features/conversation/history-view.js:663 & messages/message-edit.js:621-702 & action-capabilities.js:49-64；
  // Claude/Antigravity dynamicToolCall 问答气泡不支持编辑重发；messageEdit=false 或 messageEditReady=false 禁开编辑。
  const editSupported =
    !pane.capabilities.readOnly &&
    pane.capabilities.canEditMessages &&
    threadCapabilities?.messageEdit !== false &&
    messageEditReady !== false &&
    !item.outcomeUnknown &&
    item.sendStatus !== "unknown" &&
    !isPendingSteering &&
    !isNativeQuestionToolReply;
  // 按 6072e9be6 恢复（LP-0287）：Codex/Claude 声明 messageEditHistory=true 时保留每条原生可编辑用户消息的编辑能力；
  // Antigravity 或旧引擎未声明 messageEditHistory 时仅开放 editableMessage 指向的最后一条空闲用户消息，较早轮次禁开。
  const effectiveEditableTarget = resolveEffectiveEditableTarget({
    isUser,
    item,
    itemEditable,
    editSupported,
    historyEditSupported: threadCapabilities?.messageEditHistory === true,
    editableMessage,
    isLastUserMessage,
  });
  const effectiveHasPendingRequests = hasPendingRequests || (typeof threadRequestsCount === "number" && threadRequestsCount > 0);
  const allowFork = isPaneAllowForkEnabled(pane);
  const forkSupported =
    typeof explicitForkSupported === "boolean"
      ? explicitForkSupported
      : allowFork && (pane.backend === "codex" ? item.canForkTurn !== false : isAntigravity && item.canForkTurn === true);

  const normalizedCapabilities = threadCapabilities
    ? {
        ...threadCapabilities,
        ...(typeof threadCapabilities.fork !== "boolean" && typeof threadCapabilities.forkThread === "boolean" ? { fork: threadCapabilities.forkThread } : {}),
      }
    : undefined;

  const messageForDescriptor = {
    ...item,
    type: isUser ? "userMessage" : item.role === "assistant" ? "agentMessage" : item.role,
    hasCopyableContent,
    ...(typeof item.createdAtMs === "number" ? { sentAtMs: item.createdAtMs } : {}),
  };

  const env = {
    backend: pane.backend,
    ...(normalizedCapabilities ? { capabilities: normalizedCapabilities } : {}),
    readOnly: pane.capabilities.readOnly,
    connected,
    sessionAvailable: Boolean(pane.threadId),
    inActivity: !isUser && item.isCommentary === true,
    isSideThread: pane.paneKind === "side",
    isSubagent: pane.paneKind === "subagent",
    streaming: isUser ? false : item.streaming === true,
    completed: isUser ? true : item.streaming !== true,
    turnInProgress: isRunning,
    busy,
    stopping,
    pending,
    compacting,
    hasPendingRequests: effectiveHasPendingRequests,
    editingMessage,
    editingQueuedMessage,
    isLastUserMessage: effectiveEditableTarget,
    isLastVisibleTurn,
    editSupported,
    ...(typeof messageEditReady === "boolean" ? { messageEditReady } : {}),
    ...(typeof forkHistorySupported === "boolean" ? { forkHistorySupported } : {}),
    forkSupported,
    quoteSupported: pane.capabilities.canQuote,
    turnId: item.turnId ?? null,
  };

  let capturedDisabledReasons: Readonly<Record<string, string>> = {};
  let capturedCanQuote = false;
  let capturedCanRewind = false;
  const wrappedDescribe: typeof describeMessageObject = (msg, descEnv) => {
    const desc = describeMessage(msg, descEnv);
    if (desc?.disabledReasons && typeof desc.disabledReasons === "object") {
      capturedDisabledReasons = desc.disabledReasons;
    }
    capturedCanQuote = Boolean(desc?.canQuote);
    capturedCanRewind = Boolean(desc?.canRewind);
    return desc;
  };

  const state = messageActionState({
    item: messageForDescriptor,
    ...env,
    describeMessage: wrappedDescribe,
  });

  // 按 6072e9be6 恢复（LP-0230）：旧位置 scripts/harness-core-primitives.test.mjs:3468 & core/action-guards.js:1005
  // 分支可用性真实经由 core/action-guards.js::canForkOrRewind 裁决，AGY 运行/压缩/待审批拦截，Codex 运行中放行终态回复、离线/只读统一拦截。
  const forkGuard = evaluateForkGuard({
    threadId: pane.threadId,
    backend: pane.backend,
    connected,
    readOnly: pane.capabilities.readOnly,
    creating: false,
    hasThread: Boolean(pane.threadId),
    isSideThread: pane.paneKind === "side",
    isSubagent: pane.paneKind === "subagent",
    supportsFork: forkSupported,
    hasForkTarget: Boolean(item.turnId),
    running: isAntigravity ? isRunning : false,
    compacting: isAntigravity ? compacting : false,
    hasPendingRequests: isAntigravity ? effectiveHasPendingRequests : false,
    editingMessage,
    editingQueued: editingQueuedMessage,
    busySending: busy,
    busyStopping: stopping,
    pendingReceipt: pending,
  });
  const forkVisible = Boolean(state.canFork) && hasForkHandler;
  const forkDisabled = forkVisible ? Boolean(state.forkDisabled) || !forkGuard.allowed : true;
  return {
    canCopy: Boolean(state.canCopy),
    copyDisabledReason: capturedDisabledReasons.copy ?? "",
    canQuote: capturedCanQuote,
    canEdit: Boolean(state.canEdit) && hasEditHandler,
    canFork: forkVisible && !forkDisabled,
    forkVisible,
    forkDisabled,
    forkDisabledReason: capturedDisabledReasons.fork || (!forkGuard.allowed ? forkGuard.reason : ""),
    canRewind: capturedCanRewind,
    sentAtMs: typeof state.sentAtMs === "number" && Number.isFinite(state.sentAtMs) ? state.sentAtMs : null,
    disabledReasons: capturedDisabledReasons,
  };
}

export function usePaneMessageActionCaps(
  props: PaneMessageRowProps,
  forkSupported: boolean,
  evaluateForkGuard: typeof canForkOrRewind,
): ConversationMessageActionCapabilities {
  const { item, pane, isEditing } = props;
  return useMemo(
    () =>
      resolvePaneMessageActions({
        item,
        pane,
        connected: props.connected !== false,
        isRunning: props.isRunning,
        busy: props.busy === true,
        stopping: props.stopping === true,
        pending: props.pending === true,
        compacting: Boolean(props.compacting),
        hasPendingRequests: Boolean(props.pausedForApproval),
        editingMessage: Boolean(props.hasAnyEditingMessage || isEditing),
        editingQueuedMessage: props.editingQueuedMessage === true,
        isLastUserMessage: props.isLastUserMessage,
        isLastVisibleTurn: props.isLastVisibleTurn,
        threadCapabilities: props.threadCapabilities ?? null,
        messageEditReady: props.messageEditReady,
        editableMessage: props.editableMessage,
        itemEditable: props.itemEditable,
        threadRequestsCount: props.threadRequestsCount,
        forkHistorySupported: props.forkHistorySupported,
        forkSupported,
        hasEditHandler: Boolean(props.onEditAndResend),
        hasForkHandler: Boolean(props.onForkTurn),
        evaluateForkGuard,
      }),
    [
      evaluateForkGuard,
      forkSupported,
      isEditing,
      item,
      pane,
      props.busy,
      props.compacting,
      props.connected,
      props.editableMessage,
      props.editingQueuedMessage,
      props.forkHistorySupported,
      props.hasAnyEditingMessage,
      props.isLastUserMessage,
      props.isLastVisibleTurn,
      props.isRunning,
      props.itemEditable,
      props.messageEditReady,
      props.onEditAndResend,
      props.onForkTurn,
      props.pausedForApproval,
      props.pending,
      props.stopping,
      props.threadCapabilities,
      props.threadRequestsCount,
    ],
  );
}

export function usePaneComposerScroll({
  props,
  sessionKey,
  scrollCollapseEnabled,
  compactComposerForDock,
  transcriptHostRef,
  composerDockRef,
  localScrollAnchorRef,
  jumpingToBottomRef,
}: {
  readonly props: ConversationPaneProps;
  readonly sessionKey: string;
  readonly scrollCollapseEnabled: boolean;
  readonly compactComposerForDock: boolean;
  readonly transcriptHostRef: React.RefObject<HTMLDivElement | null>;
  readonly composerDockRef: React.RefObject<HTMLDivElement | null>;
  readonly localScrollAnchorRef: React.RefObject<ScrollAnchorController | null>;
  readonly jumpingToBottomRef: React.RefObject<boolean>;
}) {
  const { pane } = props;

  const composerScrollContextRef = useRef({
    scrollCollapseEnabled,
    hasThread: Boolean(pane.threadId),
    creating: props.creating === true,
    editingMessage: Boolean(props.editingMessageId),
    editingQueued: props.editingQueued === true,
    compactForDock: compactComposerForDock,
    onExpandComposerAtBottom: props.onExpandComposerAtBottom,
  });
  composerScrollContextRef.current = {
    scrollCollapseEnabled,
    hasThread: Boolean(pane.threadId),
    creating: props.creating === true,
    editingMessage: Boolean(props.editingMessageId),
    editingQueued: props.editingQueued === true,
    compactForDock: compactComposerForDock,
    onExpandComposerAtBottom: props.onExpandComposerAtBottom,
  };

  // OPT-042 5.4 & 5.5：是否收起不进 React 状态（零面板重渲染）；仅在 data-scroll-collapse="enabled"（手机竖屏主会话叠层态）下允许收放。
  // 阶段 4（MUST-7）：缓存已连接的 .composer-input / .composer-toolbar 引用，避免高频滚动帧重复 querySelector。
  const [composerScrollController] = useState<ComposerScrollController>(() => {
    let cachedDockEl: HTMLDivElement | null = null;
    let cachedInputEl: HTMLElement | null = null;
    let cachedToolbarEl: HTMLElement | null = null;
    const resolveComposerEls = () => {
      const dockEl = composerDockRef.current;
      if (!dockEl) {
        cachedDockEl = null;
        cachedInputEl = null;
        cachedToolbarEl = null;
        return { inputEl: null, toolbarEl: null };
      }
      if (dockEl !== cachedDockEl || !cachedInputEl?.isConnected || !dockEl.contains(cachedInputEl)) {
        cachedInputEl = dockEl.querySelector<HTMLElement>(".composer-input");
      }
      if (dockEl !== cachedDockEl || !cachedToolbarEl?.isConnected || !dockEl.contains(cachedToolbarEl)) {
        cachedToolbarEl = dockEl.querySelector<HTMLElement>(".composer-toolbar");
      }
      cachedDockEl = dockEl;
      return { inputEl: cachedInputEl, toolbarEl: cachedToolbarEl };
    };
    return createComposerScrollController({
      enabled: pane.paneKind === "main",
      isNarrowViewport: () => composerScrollContextRef.current.scrollCollapseEnabled,
      canCollapseNow: () => {
        const ctx = composerScrollContextRef.current;
        return canMobileComposerCollapseNow({
          hasThread: ctx.hasThread,
          creating: ctx.creating,
          editingMessage: ctx.editingMessage,
          editingQueued: ctx.editingQueued,
          compactForDock: ctx.compactForDock,
          dockEl: composerDockRef.current,
        });
      },
      getInputHeight: () => {
        const { inputEl } = resolveComposerEls();
        const measured = resolveComposerInputNaturalHeight(inputEl);
        return measured > 0 ? measured : 80;
      },
      getLiveReveal: () => {
        const { inputEl } = resolveComposerEls();
        return readLiveMobileComposerReveal(inputEl);
      },
      onApplyRevealStyle: (reveal, styleOptions) => {
        const { inputEl, toolbarEl } = resolveComposerEls();
        if (!inputEl && !toolbarEl) return;
        applyMobileComposerRevealStyle(inputEl, toolbarEl, reveal, styleOptions);
      },
      onRecheckFollowAtBottom: () => {
        const host = transcriptHostRef.current;
        const scrollEl =
          host?.querySelector<HTMLElement>('[data-keepalive-active="true"]:not([hidden]) [role="log"]') ?? host?.querySelector<HTMLElement>('[role="log"]');
        if (scrollEl && localScrollAnchorRef.current) {
          localScrollAnchorRef.current.onScroll({
            scrollTop: scrollEl.scrollTop,
            scrollHeight: scrollEl.scrollHeight,
            clientHeight: scrollEl.clientHeight,
          });
        }
      },
    });
  });

  // 跨越 760px 断点时重算编辑框高度；收放归位统一在 ConversationPane 的单一 useLayoutEffect 中执行（方案 5 坑点 5）。
  useEffect(() => {
    void sessionKey;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 760px)");
    const onChange = () => {
      const promptEl = composerDockRef.current?.querySelector<HTMLElement>('.composer .prompt-editor, .composer [data-role="prompt-textarea"]');
      resizePromptEditorInput(promptEl as Parameters<typeof resizePromptEditorInput>[0]);
    };
    mq.addEventListener?.("change", onChange);
    return () => {
      mq.removeEventListener?.("change", onChange);
    };
  }, [composerDockRef, sessionKey]);

  const handleUserScrollDelta = useCallback(
    (
      deltaY: number,
      meta: {
        readonly scrollTop: number;
        readonly scrollHeight: number;
        readonly clientHeight: number;
        readonly source: "scroll" | "wheel" | "touch" | "taskPlan";
      },
    ) => {
      const result = composerScrollController.scrollConversation(deltaY, meta, { recheckFollow: true });
      return {
        expandedNow: result.expandedNow,
      };
    },
    [composerScrollController],
  );

  // 对齐基线 6072e9be6（shell.js:205 & conversation-pane.js:1812）：主会话任意非程序滚动（含滚动条拖拽与键盘翻页）停止 500ms 后防抖持久化阅读位置。
  const handleUserScroll = useCallback(() => {
    if (pane.paneKind === "main") scheduleReadingPosition();
  }, [pane.paneKind]);

  const handleBeforeJumpToBottom = useCallback(() => {
    jumpingToBottomRef.current = true;
    composerScrollController.expand({ recheckFollow: false, animated: true });
  }, [composerScrollController, jumpingToBottomRef]);

  const handleExpandComposerAtBottom = useCallback(() => {
    composerScrollController.expand({ recheckFollow: false, animated: true });
    props.onExpandComposerAtBottom?.();
  }, [composerScrollController, props]);

  const handleExpandComposerForQuote = useCallback(() => {
    composerScrollController.expand({ recheckFollow: true, animated: true });
  }, [composerScrollController]);

  const handleDockStageClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      // 折叠态下点击输入卡片空白区域平滑展开输入区后立即聚焦编辑框。
      if (composerScrollController.getReveal() < 1 && (event.target === event.currentTarget || (event.target as HTMLElement)?.tagName === "FORM")) {
        composerScrollController.expand({ animated: true });
        const promptEl = composerDockRef.current?.querySelector<HTMLElement>('.composer .prompt-editor, .composer [data-role="prompt-textarea"]');
        focusPromptEditorWithGuard(promptEl as Parameters<typeof focusPromptEditorWithGuard>[0], { intent: "user-edit" });
      }
    },
    [composerDockRef, composerScrollController],
  );

  return {
    composerScrollController,
    handleUserScrollDelta,
    handleUserScroll,
    handleBeforeJumpToBottom,
    handleExpandComposerAtBottom,
    handleExpandComposerForQuote,
    handleDockStageClick,
  };
}

export function useTranscriptStageHistoryActions({
  props,
  visibleItems,
  isRunning,
  highlightedMessageId,
  transcriptHostRef,
  localScrollAnchorRef,
}: {
  readonly props: ConversationPaneProps;
  readonly visibleItems: readonly TranscriptItem[];
  readonly isRunning: boolean;
  readonly highlightedMessageId: string | null;
  readonly transcriptHostRef: React.RefObject<HTMLDivElement | null>;
  readonly localScrollAnchorRef: React.RefObject<ScrollAnchorController | null>;
}) {
  const { pane, isLoadingOlder = false, onAtTopLoadOlder, onAutoFollowChange, onRetryHistory } = props;
  const [loadingTurnId, setLoadingTurnId] = useState<string>("");
  const [retryingTopHistory, setRetryingTopHistory] = useState<boolean>(false);
  const [localLoadingOlder, setLocalLoadingOlder] = useState<boolean>(false);

  const liveSlice = useThreadStructure(pane.threadId) ?? null;
  // UI-026：按当前面板 threadId 目标键隔离读取 activeTurnId，避免跨会话残留轮次 ID 污染虚拟列表保活集合。
  const receiptActiveTurnId = useReceiptStore(state => {
    if (!pane.threadId) return null;
    const ownerKey = pane.paneKind === "side" ? `side:${pane.threadId}` : "main";
    return state.getActivityForTarget(ownerKey, buildReceiptTargetKey({ threadId: pane.threadId })).activeTurnId ?? null;
  });
  const turnsWithHistoryGap = useMemo(() => collectTurnsWithHistoryGap(liveSlice?.turns), [liveSlice?.turns]);
  const firstGapItemIdByTurn = useMemo(() => buildFirstGapItemIdByTurn(turnsWithHistoryGap, visibleItems), [turnsWithHistoryGap, visibleItems]);

  // 按 6072e9be6 恢复（LP-0592 / LP-0294）：收集编辑中、流式活跃（含 thread.activeTurnId / receipt.activeTurnId / passiveActiveTurnId / inProgress turns）与跳转锚点轮次的 Pin 保活集合
  const pinnedItemIds = useMemo(() => {
    const threadRec = liveSlice?.thread as { readonly activeTurnId?: string | null; readonly passiveActiveTurnId?: string | null } | null;
    return collectConversationPinnedItemIds({
      items: visibleItems,
      editingMessageId: props.editingMessageId,
      highlightedMessageId,
      activeTurnId: threadRec?.activeTurnId ?? receiptActiveTurnId ?? null,
      passiveActiveTurnId: threadRec?.passiveActiveTurnId ?? null,
      turns: (liveSlice?.turns as readonly { readonly id?: string; readonly status?: unknown }[] | undefined) ?? [],
    });
  }, [highlightedMessageId, liveSlice?.thread, liveSlice?.turns, props.editingMessageId, receiptActiveTurnId, visibleItems]);

  // 按 6072e9be6 恢复（LP-0294）：计算历史终态非活跃非编辑无审批条目集合用于精准标注 .is-settled-turn
  const settledItemIds = useMemo(() => {
    const threadRec = liveSlice?.thread as {
      readonly activeTurnId?: string | null;
      readonly passiveActiveTurnId?: string | null;
      readonly requests?: readonly { readonly turnId?: string | null }[];
    } | null;
    return computeSettledTranscriptItemIds({
      items: visibleItems,
      editingMessageId: props.editingMessageId,
      activeTurnId: threadRec?.activeTurnId ?? null,
      passiveActiveTurnId: threadRec?.passiveActiveTurnId ?? null,
      isRunning,
      approvals: props.approvals,
      questions: props.questions,
      elicitations: props.elicitations,
      turns: (liveSlice?.turns as readonly { readonly id?: string; readonly status?: unknown; readonly _nativeDone?: unknown }[] | undefined) ?? [],
      threadRequests: Array.isArray(threadRec?.requests) ? threadRec.requests : [],
    });
  }, [isRunning, liveSlice?.thread, liveSlice?.turns, props.approvals, props.editingMessageId, props.elicitations, props.questions, visibleItems]);

  const effectiveLoadingOlder = isLoadingOlder || localLoadingOlder;
  const topHistoryLoading = effectiveLoadingOlder || retryingTopHistory;
  const anyHistoryLoading = topHistoryLoading || Boolean(loadingTurnId);
  // 按 6072e9be6 恢复（LP-0559）：拆分顶部翻页与轮次内过程记录补载锁——单轮补载在途时不锁死顶部「加载更早的消息」，
  // 而顶部翻页在途时同步驱动顶部「加载中…」并禁用全部轮次断层按钮。
  const handleAtTopLoadOlder = useCallback(() => {
    if (!onAtTopLoadOlder || topHistoryLoading) return;
    setLocalLoadingOlder(true);
    return Promise.resolve(onAtTopLoadOlder()).finally(() => setLocalLoadingOlder(false));
  }, [onAtTopLoadOlder, topHistoryLoading]);
  const handleRetryTopHistory = useCallback(() => {
    if (!onRetryHistory || topHistoryLoading) return;
    setRetryingTopHistory(true);
    Promise.resolve(onRetryHistory()).finally(() => setRetryingTopHistory(false));
  }, [onRetryHistory, topHistoryLoading]);

  // 按 6072e9be6 恢复（LP-0565 / LP-0616）：旧位置 assets/harness/features/conversation/history-view.js:557-560；
  // 优先调用上层透传的 onLoadOlderTurnItems，否则经主面板 pane.loadHistory(true, turnId) 或 onAtTopLoadOlder 拉取单轮更早过程记录。
  const handleLoadTurnOlderItems = useCallback(
    (turnId: string, cursor?: string) => {
      if (!turnId || anyHistoryLoading) return;
      const action = props.onLoadOlderTurnItems
        ? () => props.onLoadOlderTurnItems!(turnId, cursor ?? "")
        : (() => {
            const mainPane = getMainConversationPane() as { readonly loadHistory?: (older?: boolean, targetTurnId?: string) => unknown } | null;
            if (typeof mainPane?.loadHistory === "function") return () => mainPane.loadHistory!(true, turnId);
            return onAtTopLoadOlder;
          })();
      if (!action) return;
      setLoadingTurnId(turnId);
      Promise.resolve(action()).finally(() => {
        setLoadingTurnId(prev => (prev === turnId ? "" : prev));
      });
    },
    [anyHistoryLoading, onAtTopLoadOlder, props.onLoadOlderTurnItems],
  );

  // 按 6072e9be6 恢复（LP-0552）：旧位置 assets/harness/features/conversation/conversation-pane.js:924-938
  // 导航栏拖扫命中本地已加载但 DOM 已被虚拟卸载的轮次时同步估算偏移滚动，严禁触发远程补载。
  const handleScrollToVirtualTurn = useCallback(
    (entry: Parameters<NonNullable<ConversationPaneProps["onScrollToVirtualTurn"]>>[0]) => {
      if (props.onScrollToVirtualTurn) {
        props.onScrollToVirtualTurn(entry);
        return;
      }
      const host = transcriptHostRef.current;
      const scroller = host?.querySelector<HTMLElement>('[role="log"]') ?? null;
      const turnId = entry.turnId || "";
      if (!turnId || !scroller) return;
      scrollTranscriptToVirtualTurn({
        turnId,
        items: visibleItems,
        scroller,
        controller: localScrollAnchorRef.current,
        findRenderedTurnNode: tid => {
          const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(tid) : tid.replace(/["\\]/g, "\\$&");
          return scroller.querySelector<HTMLElement>(`[data-turn-id="${escaped}"]`) ?? null;
        },
        onDetachAutoFollow: () => detachAutoFollowBeforeScrollNavigate(localScrollAnchorRef.current, onAutoFollowChange),
        onBeginProgrammaticNav: () => localScrollAnchorRef.current?.beginProgrammaticNavigation({ smooth: false }),
      });
    },
    [localScrollAnchorRef, onAutoFollowChange, props, transcriptHostRef, visibleItems],
  );

  const lastUserMessageId = useMemo(() => findLastEditableUserMessageId(visibleItems), [visibleItems]);
  const lastVisibleTurnId = useMemo(() => findLastVisibleTurnId(visibleItems), [visibleItems]);

  return {
    liveSlice,
    loadingTurnId,
    effectiveLoadingOlder,
    anyHistoryLoading,
    firstGapItemIdByTurn,
    pinnedItemIds,
    settledItemIds,
    handleAtTopLoadOlder,
    handleRetryTopHistory,
    handleLoadTurnOlderItems,
    handleScrollToVirtualTurn,
    lastUserMessageId,
    lastVisibleTurnId,
  };
}

function useVisibleTranscriptItems(items: ConversationPaneProps["items"], backend: ConversationPaneProps["pane"]["backend"]) {
  return useMemo(() => filterVisibleTranscriptItems(items, backend), [items, backend]);
}

export function usePaneReadAndDockLifecycle({
  props,
  localScrollAnchorRef,
  jumpingToBottomRef,
  transcriptHostRef,
}: {
  readonly props: ConversationPaneProps;
  readonly localScrollAnchorRef: React.RefObject<ScrollAnchorController | null>;
  readonly jumpingToBottomRef: React.RefObject<boolean>;
  readonly transcriptHostRef?: React.RefObject<HTMLDivElement | null>;
}) {
  const {
    pane,
    items,
    windowMode = "live_tail",
    onMarkRead,
    onAutoFollowChange,
    onSubmitPrompt,
    approvals = [],
    questions = [],
    elicitations = [],
    dockRequestOrder,
    dockMode: controlledDockMode,
    onDockModeChange,
    scrollAnchorRef,
  } = props;
  const { visibleItems, retryChainSummary } = useVisibleTranscriptItems(items, pane.backend);
  const itemsCount = items.length;
  const [nonAbsorbingResizeToken, setNonAbsorbingResizeToken] = useState(0);
  const [preserveScrollResizeToken, setPreserveScrollResizeToken] = useState(0);
  const [outerActivityToggleToken, setOuterActivityToggleToken] = useState(0);
  const prevOuterActivityToggleTokenRef = useRef(0);
  const outerActivityNextOpenRef = useRef<boolean | undefined>(undefined);
  const [userSendSignal, setUserSendSignal] = useState(0);
  const autoFollowRef = useRef<boolean>(true);
  const isActiveThread = props.confirmedRunning === true || props.isStreaming === true;

  const handleScrollAnchorRef = useCallback(
    (controller: ScrollAnchorController | null) => {
      localScrollAnchorRef.current = controller;
      if (!scrollAnchorRef) return;
      if (typeof scrollAnchorRef === "function") scrollAnchorRef(controller);
      else (scrollAnchorRef as { current: ScrollAnchorController | null }).current = controller;
    },
    [localScrollAnchorRef, scrollAnchorRef],
  );

  useEffect(() => {
    autoFollowRef.current = localScrollAnchorRef.current ? localScrollAnchorRef.current.getState().autoFollow : true;
  }, [localScrollAnchorRef, pane.threadId]);

  const guardedMarkRead = useCallback(
    (threadId: string) => {
      if (!onMarkRead) return;
      const autoFollow = localScrollAnchorRef.current ? localScrollAnchorRef.current.getState().autoFollow : autoFollowRef.current;
      // 按 6072e9be6 恢复（LP-0840 / LP-0554）：滚离底部（autoFollow=false）、无 readReceipts、DETACHED 或活跃执行中均不自动上报已读。
      if (!canTriggerPaneReachedBottomRead({ pane, windowMode, isActiveThread })) return;
      if (shouldSuppressPaneAutoRead({ windowMode, isReadOnly: pane.capabilities.readOnly, autoFollow })) return;
      onMarkRead(threadId);
    },
    [isActiveThread, localScrollAnchorRef, onMarkRead, pane, windowMode],
  );

  const handlePaneAutoFollowChange = useCallback(
    (nextAutoFollow: boolean) => {
      const prevAutoFollow = autoFollowRef.current;
      autoFollowRef.current = nextAutoFollow;
      onAutoFollowChange?.(nextAutoFollow);
      if (!jumpingToBottomRef.current && !prevAutoFollow && nextAutoFollow && pane.threadId) {
        guardedMarkRead(pane.threadId);
      }
    },
    [guardedMarkRead, jumpingToBottomRef, onAutoFollowChange, pane.threadId],
  );

  const dock = useConversationDockController({
    pane,
    windowMode,
    itemsCount,
    isActiveThread,
    getAutoFollow: () => (localScrollAnchorRef.current ? localScrollAnchorRef.current.getState().autoFollow : autoFollowRef.current),
    onMarkRead: onMarkRead ? guardedMarkRead : undefined,
    approvals,
    questions,
    elicitations,
    requestOrder: dockRequestOrder,
    controlledDockMode,
    onDockModeChange,
  });

  // 按 6072e9be6 恢复（LP-0554）：旧位置 assets/harness/features/conversation/conversation-pane.js:1757-1764,1839
  const handleReachedBottomRead = useCallback(() => {
    jumpingToBottomRef.current = false;
    if (!onMarkRead || !pane.threadId) return;
    if (!canTriggerPaneReachedBottomRead({ pane, windowMode, isActiveThread })) return;
    onMarkRead(pane.threadId);
  }, [isActiveThread, jumpingToBottomRef, onMarkRead, pane, windowMode]);

  // UI-050（4.1-2）：第 1 层历史活动组手动点击外层 <summary>（outer-group）跳过当帧贴底，并在排版提交后按方向与真实离底距离核验脱附。
  const handleToggleActivity = useCallback((source?: ActivityToggleSource, nextOpen?: boolean) => {
    setNonAbsorbingResizeToken(prev => prev + 1);
    if (source === "outer-group") {
      outerActivityNextOpenRef.current = nextOpen;
      setPreserveScrollResizeToken(prev => prev + 1);
      setOuterActivityToggleToken(prev => prev + 1);
    }
  }, []);
  useLayoutEffect(() => {
    if (prevOuterActivityToggleTokenRef.current === outerActivityToggleToken) return;
    prevOuterActivityToggleTokenRef.current = outerActivityToggleToken;
    reconcileOuterActivityToggleScrollDetach({
      controller: localScrollAnchorRef.current,
      host: transcriptHostRef?.current ?? null,
      isActiveThread,
      nextOpen: outerActivityNextOpenRef.current,
      bottomSnapThresholdPx: BOTTOM_SNAP_THRESHOLD_PX,
      onAutoFollowChange: handlePaneAutoFollowChange,
    });
  }, [handlePaneAutoFollowChange, isActiveThread, localScrollAnchorRef, outerActivityToggleToken, transcriptHostRef]);
  // 对齐基线 6072e9be6（activity.js:324-328 & conversation-pane.js:1980）：第 2/3 层过程明细展开/收起时清零收缩缓冲并跳过该次贴底滚动。
  const handleToggleActivityDetail = useCallback(() => {
    setNonAbsorbingResizeToken(prev => prev + 1);
    setPreserveScrollResizeToken(prev => prev + 1);
  }, []);
  const handleTranscriptAreaClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (dock.currentDockMode !== "composer-focus") return;
      if (isApprovalOutsideClickExempt(event.target as Element | null, pane.paneId)) return;
      const sel = typeof window !== "undefined" && typeof window.getSelection === "function" ? window.getSelection() : null;
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
      dock.dispatchDockEvent("composer-blur-outside");
    },
    [dock, pane.paneId],
  );
  const handlePromptSubmit = useCallback(
    (payload: PromptSubmitPayload) => {
      setUserSendSignal(prev => prev + 1);
      dock.dispatchDockEvent("composer-submitted");
      onSubmitPrompt?.(payload);
    },
    [dock, onSubmitPrompt],
  );

  return {
    dock,
    nonAbsorbingResizeToken,
    preserveScrollResizeToken,
    userSendSignal,
    visibleItems,
    retryChainSummary,
    handleScrollAnchorRef,
    handlePaneAutoFollowChange,
    handleReachedBottomRead,
    handleToggleActivity,
    handleToggleActivityDetail,
    handleTranscriptAreaClick,
    handlePromptSubmit,
  };
}
