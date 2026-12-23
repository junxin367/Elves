import { copyRichContent, serializeRichSkillSelection } from "@elves/ui";
import type { canForkOrRewind } from "../../../../../assets/harness/core/action-guards.js";
import type { describeMessageObject } from "../../../../../assets/harness/core/object-capabilities.js";
import type { ScrollAnchorController } from "../../engines/virtual";
import { observeSendTimingMessages, observeSendTimingQueue } from "../../protocol/composer/send-timing";
import {
  getFocusedConversationPane,
  getMainConversationPane,
  registerConversationPane,
  setFocusedConversationPane,
  unregisterConversationPane,
} from "../../protocol/core/pane-registry";
import { resolveMessageCopyText } from "../workspaceViewProjectors";
import { type TranscriptWindowMode, shouldSuppressReadReport } from "./conversationCoreModel";
import {
  type ConversationPaneIdentity,
  type TranscriptItem,
  collapseTranscriptRetryErrorItems,
  shouldShowOptimisticMessageInTranscript,
} from "./conversationModel";
import { buildInlineSegmentsFromPrompt, buildRichClipboardHtmlFromSegments } from "./inlineRichSegments";
import type { ExtendedTranscriptItem } from "./UserMessageLayers";

// 按 6072e9be6 恢复（LP-0848）：旧位置 assets/harness/features/quotes/toolbar.js:136-138；
// 汇总当前会话的顶部引用与行内短引用总数，供手机全屏留页收集 dock 展示与更新。
export function resolvePaneCollectedQuoteCount(input: {
  readonly collectedQuoteCount?: number;
  readonly quotes?: readonly unknown[];
  readonly inlineQuotes?: readonly unknown[];
}): number {
  if (typeof input.collectedQuoteCount === "number" && Number.isFinite(input.collectedQuoteCount) && input.collectedQuoteCount >= 0) {
    return input.collectedQuoteCount;
  }
  return (input.quotes?.length ?? 0) + (input.inlineQuotes?.length ?? 0);
}

/**
 * 按 6072e9be6 恢复（LP-0840）：旧位置 assets/harness/features/conversation/session-reader.js:2203
 * 将面板当前 autoFollow 状态透传给 shouldSuppressReadReport，滚离底部时抑制自动已读上报。
 */
export function shouldSuppressPaneAutoRead(options: {
  readonly windowMode: TranscriptWindowMode;
  readonly isReadOnly: boolean;
  readonly autoFollow: boolean;
}): boolean {
  return shouldSuppressReadReport({
    windowMode: options.windowMode,
    isReadOnly: options.isReadOnly,
    autoFollow: options.autoFollow,
  });
}

/**
 * 按 6072e9be6 恢复（LP-0556）：旧位置 assets/harness/features/conversation/conversation-pane.js:3170-3173；
 * 用户点击或拖扫消息导览刻度栏跳转前先解除自动贴底跟随，防止流式输出或下一帧立即拉回底部。
 */
export function detachAutoFollowBeforeScrollNavigate(controller: ScrollAnchorController | null, onAutoFollowChange?: (autoFollow: boolean) => void): void {
  if (controller) {
    const wasFollowing = controller.getState().autoFollow;
    controller.onUserScrollIntent("up");
    if (!wasFollowing) onAutoFollowChange?.(false);
    return;
  }
  onAutoFollowChange?.(false);
}

export interface ComposerScrollControllerOptions {
  readonly enabled: boolean;
  readonly isNarrowViewport: () => boolean;
  readonly canCollapseNow: () => boolean;
  readonly getInputHeight?: () => number;
  readonly onApplyRevealStyle?: (reveal: number) => void;
  readonly onCollapsedChange?: (collapsed: boolean) => void;
  readonly onRecheckFollowAtBottom?: () => void;
}

export interface ComposerScrollController {
  readonly getReveal: () => number;
  readonly isCollapsed: () => boolean;
  readonly expand: (options?: { readonly recheckFollow?: boolean }) => boolean;
  readonly scrollConversation: (
    delta: number,
    metrics: { readonly scrollTop: number; readonly scrollHeight: number; readonly clientHeight: number },
    options?: { readonly recheckFollow?: boolean },
  ) => { readonly expandedNow: boolean };
  readonly handleViewportChange: (isNarrow: boolean) => void;
}

/**
 * 按 6072e9be6 恢复（LP-0523）：旧位置 assets/harness/features/composer/session-composer.js:314-325 & composer.js:175-308
 * 手机端/窄视口（<= 760px）主会话滚动正文平滑折叠输入区，滑到底部/聚焦/引用/审批展开或切回桌面宽度（> 760px）自动恢复展开；
 * 侧边会话与子智能体不启用（enabled: false）。
 */
export function createComposerScrollController({
  enabled,
  isNarrowViewport,
  canCollapseNow,
  getInputHeight = () => 80,
  onApplyRevealStyle,
  onCollapsedChange,
  onRecheckFollowAtBottom,
}: ComposerScrollControllerOptions): ComposerScrollController {
  let reveal = 1;
  let lastCollapsed = false;

  const setReveal = (value: number, { recheckFollow = true }: { readonly recheckFollow?: boolean } = {}): boolean => {
    // reveal 仅在移动端（<= 760px）才会折叠为 < 1；跨越 760px 切回桌面端触发 handleViewportChange 时
    // isNarrowViewport() 已为 false，因此必须按 reveal < 1 判定原折叠态，确保底部会话同步恢复贴底跟随。（LP-0523 按 6072e9be6 恢复）
    const wasCollapsed = reveal < 1;
    const safeValue = Number.isFinite(value) ? value : 1;
    reveal = Math.max(0, Math.min(1, safeValue));
    onApplyRevealStyle?.(reveal);
    const nextCollapsed = enabled && isNarrowViewport() && reveal < 1;
    if (nextCollapsed !== lastCollapsed) {
      lastCollapsed = nextCollapsed;
      onCollapsedChange?.(nextCollapsed);
    }
    const expandedNow = wasCollapsed && reveal === 1;
    // 输入区从折叠态恢复完全展开（reveal: <1 -> 1）时通知主会话面板复核是否已处于底部并恢复贴底跟随；
    // 由切会话/显式回底触发时传 recheckFollow: false，由调用方按单一顺序处理。
    if (recheckFollow && expandedNow) {
      onRecheckFollowAtBottom?.();
    }
    return expandedNow;
  };

  const expand = (options?: { readonly recheckFollow?: boolean }) => setReveal(1, options);

  const scrollConversation = (
    delta: number,
    metrics: { readonly scrollTop: number; readonly scrollHeight: number; readonly clientHeight: number },
    { recheckFollow = true }: { readonly recheckFollow?: boolean } = {},
  ): { readonly expandedNow: boolean } => {
    if (!enabled || !isNarrowViewport() || !Number.isFinite(delta) || delta === 0 || !canCollapseNow()) {
      return { expandedNow: false };
    }
    if (delta < 0) {
      if (metrics.scrollTop <= 0 || metrics.scrollHeight <= metrics.clientHeight + 1) {
        return { expandedNow: false };
      }
    }
    const inputHeight = getInputHeight();
    const distance = Math.max(160, (Number.isFinite(inputHeight) && inputHeight > 0 ? inputHeight : 80) * 2);
    const expandedNow = setReveal(reveal + delta / distance, { recheckFollow });
    return { expandedNow };
  };

  const handleViewportChange = (isNarrow: boolean) => {
    if (!isNarrow) {
      expand({ recheckFollow: true });
    }
  };

  return {
    getReveal: () => reveal,
    isCollapsed: () => enabled && isNarrowViewport() && reveal < 1,
    expand,
    scrollConversation,
    handleViewportChange,
  };
}

/**
 * 按 6072e9be6 恢复（LP-0592 / LP-0294）：旧位置 assets/harness/features/conversation/history-view.js:454-522 & windowed-transcript.js:387-750
 * 收集需要虚拟滚动 Pin 保活的条目 ID：正在行内编辑、流式活跃（含 activeTurnId / passiveActiveTurnId / turn.status==="inProgress"）与跳转高亮锚点。
 */
export function collectConversationPinnedItemIds({
  items,
  editingMessageId,
  highlightedMessageId,
  activeTurnId,
  passiveActiveTurnId,
  turns,
}: {
  readonly items: readonly TranscriptItem[];
  readonly editingMessageId?: string | null;
  readonly highlightedMessageId?: string | null;
  readonly activeTurnId?: string | null;
  readonly passiveActiveTurnId?: string | null;
  readonly turns?: readonly { readonly id?: string; readonly status?: unknown }[];
}): readonly string[] {
  const pinned = new Set<string>();
  const pinnedTurns = new Set<string>();
  if (activeTurnId) pinnedTurns.add(activeTurnId);
  if (passiveActiveTurnId) pinnedTurns.add(passiveActiveTurnId);
  if (Array.isArray(turns)) {
    for (const turn of turns) {
      if (typeof turn?.id === "string" && turn.id && turn.status === "inProgress") {
        pinnedTurns.add(turn.id);
      }
    }
  }
  if (editingMessageId) {
    pinned.add(editingMessageId);
    const editingItem = items.find(it => it.id === editingMessageId);
    if (editingItem?.turnId) pinnedTurns.add(editingItem.turnId);
  }
  if (highlightedMessageId) {
    pinned.add(highlightedMessageId);
  }
  // 两遍扫描：先汇总带 streaming/activityRunning 标记的所属轮次，再统一保活整轮全部条目（含前置 userMessage）。
  for (const item of items) {
    if (item.streaming === true || item.activityRunning === true) {
      pinned.add(item.id);
      if (item.turnId) pinnedTurns.add(item.turnId);
    }
  }
  for (const item of items) {
    if (item.turnId && pinnedTurns.has(item.turnId)) {
      pinned.add(item.id);
    }
  }
  return [...pinned];
}

const SETTLED_TERMINAL_TURN_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled", "canceled"]);

/**
 * 按 6072e9be6 恢复（LP-0561）：旧位置 assets/harness/features/conversation/history-view.js:363,729-731,744-746
 * 统一以 pane.capabilities.allowFork 门控分支入口：显式声明布尔值时优先遵守，否则主会话非只读默认允许、侧边与子智能体屏蔽。
 */
export function isPaneAllowForkEnabled(pane: ConversationPaneIdentity): boolean {
  const explicit = (pane.capabilities as { readonly allowFork?: boolean }).allowFork;
  if (typeof explicit === "boolean") return explicit;
  return pane.paneKind === "main" && !pane.capabilities.readOnly;
}

/**
 * 按 6072e9be6 恢复（LP-0294）：旧位置 assets/harness/features/conversation/history-view.js:952-967
 * 仅给历史终态、非流式活跃、非行内编辑中、非含活跃审批/提问/表单的条目集合标注 .is-settled-turn，
 * 避免流式生长、编辑或待审批轮次触发冻结优化高度抖动。
 */
export function computeSettledTranscriptItemIds({
  items,
  editingMessageId,
  activeTurnId,
  passiveActiveTurnId,
  isRunning = false,
  approvals = [],
  questions = [],
  elicitations = [],
  turns = [],
  threadRequests = [],
}: {
  readonly items: readonly TranscriptItem[];
  readonly editingMessageId?: string | null;
  readonly activeTurnId?: string | null;
  readonly passiveActiveTurnId?: string | null;
  readonly isRunning?: boolean;
  readonly approvals?: readonly { readonly id?: string; readonly turnId?: string | null }[];
  readonly questions?: readonly { readonly id?: string; readonly turnId?: string | null }[];
  readonly elicitations?: readonly { readonly id?: string; readonly turnId?: string | null }[];
  readonly turns?: readonly { readonly id?: string; readonly status?: unknown; readonly _nativeDone?: unknown }[];
  readonly threadRequests?: readonly { readonly id?: string; readonly turnId?: string | null }[];
}): ReadonlySet<string> {
  const unsettledTurns = new Set<string>();
  if (activeTurnId) unsettledTurns.add(activeTurnId);
  if (passiveActiveTurnId) unsettledTurns.add(passiveActiveTurnId);

  let lastTurnId: string | null = null;
  for (const item of items) {
    if (item.turnId) lastTurnId = item.turnId;
    if (editingMessageId && item.id === editingMessageId && item.turnId) {
      unsettledTurns.add(item.turnId);
    }
    if ((item.streaming === true || item.activityRunning === true) && item.turnId) {
      unsettledTurns.add(item.turnId);
    }
  }
  for (const turn of turns) {
    const tid = typeof turn.id === "string" ? turn.id : "";
    if (!tid) continue;
    const status = typeof turn.status === "string" ? turn.status : "";
    if ((status && !SETTLED_TERMINAL_TURN_STATUSES.has(status)) || turn._nativeDone === false) {
      unsettledTurns.add(tid);
    }
  }
  if (isRunning && lastTurnId) {
    unsettledTurns.add(lastTurnId);
  }
  let hasUnscopedBlockingRequest = false;
  for (const req of [...approvals, ...questions, ...elicitations, ...threadRequests]) {
    if (typeof req?.turnId === "string" && req.turnId) {
      unsettledTurns.add(req.turnId);
    } else if (req) {
      hasUnscopedBlockingRequest = true;
    }
  }
  if (hasUnscopedBlockingRequest && lastTurnId) {
    unsettledTurns.add(lastTurnId);
  }

  const settled = new Set<string>();
  for (const item of items) {
    if (editingMessageId && item.id === editingMessageId) continue;
    if (item.streaming === true || item.activityRunning === true) continue;
    if (item.turnId && unsettledTurns.has(item.turnId)) continue;
    settled.add(item.id);
  }
  return settled;
}

/**
 * 按 6072e9be6 恢复（LP-0562 / LP-0640 / LP-0116）：旧位置 assets/harness/features/conversation/history-view.js:736-740 & user-content.js:163-177
 * 统一复用 workspaceViewProjectors::resolveMessageCopyText 提取可复制正文（含助手内部标记剥离、问答气泡拼接与引用格式化）。
 */
export function resolveTranscriptItemCopyText(item: ExtendedTranscriptItem): string {
  if (item.role === "user") {
    if (item.questionReplies && item.questionReplies.length > 0) {
      return item.questionReplies.map(reply => `${reply.question.trim()}\n${reply.answer ?? ""}`).join("\n\n");
    }
    const quotedReferences =
      item.quotes && item.quotes.length > 0
        ? item.quotes.map(quote => ({
            id: quote.id,
            kind: quote.kind,
            text: quote.text,
            preview: quote.preview,
            title: quote.title,
            role: quote.role,
            path: quote.sourcePath,
            lineRange: quote.lineRange,
            lineStart: quote.lineStart,
            lineEnd: quote.lineEnd,
            location: quote.location,
            fileKind: quote.fileKind,
          }))
        : undefined;
    return resolveMessageCopyText({
      type: "userMessage",
      text: item.text ?? "",
      ...(quotedReferences ? { quotedReferences, quotePromptText: item.text ?? "" } : { displayText: item.text ?? "" }),
    });
  }
  const rawText = item.text || item.errorMessage || item.errorPayload?.message || "";
  if (!rawText) return "";
  return resolveMessageCopyText({
    type: item.role === "assistant" ? "agentMessage" : item.role,
    text: rawText,
  });
}

/**
 * 用户要求复制粘贴时保留行内引用标签效果：对含行内短引用 / @文件提及 / Skill 的用户消息，同步生成携带 data-elves-* 元数据的 text/html，
 * 使点击消息操作栏「复制」或右键「复制全文」后粘贴回编辑框无损还原原子芯片，粘贴到外部纯文本软件仍保持干净 Markdown。
 */
export function resolveTranscriptItemRichCopyHtml(item: ExtendedTranscriptItem): string | null {
  if (item.role !== "user" || (item.questionReplies && item.questionReplies.length > 0)) return null;
  const hasChips = Boolean((item.inlineQuotes?.length ?? 0) > 0 || (item.fileMentions?.length ?? 0) > 0 || (item.skills?.length ?? 0) > 0);
  if (!hasChips) return null;
  const segments = buildInlineSegmentsFromPrompt(item.text ?? "", {
    inlineQuotes: item.inlineQuotes,
    fileMentions: item.fileMentions,
    skills: item.skills,
  });
  return buildRichClipboardHtmlFromSegments(segments, { topQuotes: item.quotes });
}

/**
 * 拦截会话面板（已发送气泡与排队消息行）上的原生 Ctrl+C / Cmd+C 复制事件：
 * 当选区包含完整的行内短引用 / @文件提及 / Skill 标签时，复用 serializeRichSkillSelection 写入可读纯文本与 data-elves-* 富文本 HTML；
 * 编辑框（contenteditable / textarea / input）自身已具备专属复制逻辑，此处直接放行。
 */
export function handleConversationPaneNativeCopy(
  event: {
    readonly defaultPrevented?: boolean;
    readonly target?: EventTarget | null;
    readonly clipboardData?: DataTransfer | null;
    readonly preventDefault?: () => void;
  },
  container?: HTMLElement | null,
): boolean {
  if (!event || event.defaultPrevented || !event.clipboardData) return false;
  const targetEl = event.target && (event.target as Node).nodeType === 1 ? (event.target as Element) : (event.target as Node | null)?.parentElement;
  if (targetEl?.closest?.('[contenteditable="true"], textarea, input')) return false;
  const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  if (!range || range.collapsed) return false;
  if (container && typeof container.contains === "function" && !container.contains(range.commonAncestorContainer)) return false;
  const rich = serializeRichSkillSelection(range);
  if (!rich) return false;
  event.preventDefault?.();
  event.clipboardData.setData("text/plain", rich.plain);
  event.clipboardData.setData("text/html", rich.html);
  return true;
}

/**
 * 按 6072e9be6 恢复（LP-0562）：旧位置 assets/harness/features/conversation/history-view.js:736-740
 * 空文本消息点击复制不再静默吞掉，而是明确提示「这条消息没有可复制的文字」。
 */
export function executeCopyTranscriptItem(
  item: ExtendedTranscriptItem,
  handlers: {
    readonly onCopyMessageText?: (text: string, item: TranscriptItem, richHtml?: string) => void;
    readonly onNotice?: (message: string, isError?: boolean) => void;
    readonly writeClipboard?: (text: string, richHtml?: string) => void;
  },
): boolean {
  const content = resolveTranscriptItemCopyText(item);
  if (!content) {
    if (handlers.onCopyMessageText) {
      handlers.onCopyMessageText("", item);
    } else {
      handlers.onNotice?.("这条消息没有可复制的文字", false);
    }
    return false;
  }
  const richHtml = resolveTranscriptItemRichCopyHtml(item) ?? undefined;
  if (handlers.onCopyMessageText) {
    handlers.onCopyMessageText(content, item, richHtml);
  } else if (handlers.writeClipboard) {
    handlers.writeClipboard(content, richHtml);
  } else if (richHtml) {
    void copyRichContent({ plain: content, html: richHtml }, { silent: true });
  } else if (typeof globalThis.navigator?.clipboard?.writeText === "function") {
    void globalThis.navigator.clipboard.writeText(content);
  }
  return true;
}

/**
 * 按 6072e9be6 恢复（LP-0052）：旧位置 assets/harness/features/conversation/history-view.js:1198；
 * 正文用户消息 DOM 提交后按稳定消息身份通知 send-timing 记录渲染与双 rAF 可见耗时。
 */
export function observeConversationPaneSendTimingMessages(
  threadId: string | null | undefined,
  host: Element | null | undefined,
  visibleItems: readonly TranscriptItem[],
  durationMs = 0,
): void {
  const resolvedId = typeof threadId === "string" ? threadId.trim() : "";
  if (!resolvedId || !host) return;
  const userNodes = new Map<string, Element>();
  const rawNodes = host.querySelectorAll('article[data-message-role="user"]');
  for (const node of rawNodes) {
    const id = (node as HTMLElement).dataset?.messageId || node.getAttribute("data-message-id") || "";
    if (id) userNodes.set(id, node);
  }
  const renderedItems = new Map<string, { readonly item: Record<string, unknown>; readonly node: Element }>();
  for (const item of visibleItems) {
    if (item.role !== "user") continue;
    const node = userNodes.get(item.id);
    if (!node) continue;
    const key = item.turnId ? `${item.turnId}:${item.id}` : item.id;
    renderedItems.set(key, {
      item: {
        type: "userMessage",
        id: item.id,
        ...(item.nativeId ? { nativeId: item.nativeId } : {}),
        ...(item.clientId ? { clientId: item.clientId } : {}),
        ...(item.clientUserMessageId ? { clientUserMessageId: item.clientUserMessageId } : {}),
        ...(item.serverClientUserMessageId ? { serverClientUserMessageId: item.serverClientUserMessageId } : {}),
      },
      node,
    });
  }
  if (renderedItems.size === 0) return;
  observeSendTimingMessages(resolvedId, host, renderedItems, Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0);
}

/**
 * 按 6072e9be6 恢复（LP-0052）：旧位置 assets/harness/features/queue/queue.js:856,881；
 * 队列清空导致 QueueSection 卸载时经由保持连接的 composerDockRef 观察队列消失，确保引导移除耗时稳定上报。
 */
export function observeConversationPaneSendTimingQueue(threadId: string | null | undefined, dockHost: Element | null | undefined, durationMs = 0): void {
  const resolvedId = typeof threadId === "string" ? threadId.trim() : "";
  if (!resolvedId || !dockHost) return;
  const queueRoot = dockHost.querySelector('[data-role="queue-section"]') ?? dockHost;
  observeSendTimingQueue(resolvedId, queueRoot, Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0);
}

export interface ConversationPaneFocusRootLike {
  readonly hidden?: boolean | string;
  readonly closest?: (selector: string) => unknown;
  readonly contains?: (other: Node | null) => boolean;
  readonly addEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => void;
  readonly removeEventListener?: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => void;
}

export interface ConversationPaneFocusHandle {
  readonly id: string;
  readonly paneId: string;
  readonly mode: ConversationPaneIdentity["paneKind"];
  readonly primaryMain: boolean;
  readonly threadId: string | null;
  readonly backend: ConversationPaneIdentity["backend"];
  readonly capabilities: ConversationPaneIdentity["capabilities"];
  readonly composer: Readonly<{ readonly paneId: string }> | null;
  readonly root: ConversationPaneFocusRootLike | null;
  readonly visible: boolean;
  disposed: boolean;
}

export interface BindConversationPaneFocusOptions {
  readonly getPane: () => ConversationPaneIdentity;
  readonly setFocusedPane?: typeof setFocusedConversationPane;
  readonly getFocusedPane?: typeof getFocusedConversationPane;
  readonly getMainPane?: typeof getMainConversationPane;
  readonly registerSidePane?: typeof registerConversationPane;
  readonly unregisterSidePane?: typeof unregisterConversationPane;
}

/**
 * 按 6072e9be6 恢复（LP-0555）：旧位置 assets/harness/features/conversation/conversation-pane.js:1986-1999；
 * 在会话面板根节点以捕获阶段（capture: true）监听 pointerdown 与 focusin，登记当前活动会话面板至 pane-registry，
 * 供全局 Esc 仲裁、浮层归属、焦点恢复守卫与最近可写面板追踪准确区分主面板、侧边面板与只读子智能体。
 */
export function bindConversationPaneFocusTracking(
  root: ConversationPaneFocusRootLike | null | undefined,
  options: BindConversationPaneFocusOptions,
): { readonly paneHandle: ConversationPaneFocusHandle | null; readonly dispose: () => void } {
  if (!root || typeof root.addEventListener !== "function") {
    return { paneHandle: null, dispose: () => {} };
  }
  const setFocused = options.setFocusedPane ?? setFocusedConversationPane;
  const getFocused = options.getFocusedPane ?? getFocusedConversationPane;
  const getMain = options.getMainPane ?? getMainConversationPane;
  const registerSide = options.registerSidePane ?? registerConversationPane;
  const unregisterSide = options.unregisterSidePane ?? unregisterConversationPane;
  const initialPane = options.getPane();
  const isMain = initialPane.paneKind === "main";
  const composerMarker = Object.freeze({ paneId: initialPane.paneId });

  const paneHandle: ConversationPaneFocusHandle = {
    id: initialPane.paneId,
    paneId: initialPane.paneId,
    mode: initialPane.paneKind,
    primaryMain: isMain,
    disposed: false,
    get threadId() {
      return options.getPane().threadId ?? null;
    },
    get backend() {
      return options.getPane().backend;
    },
    get capabilities() {
      return options.getPane().capabilities;
    },
    get composer() {
      const current = options.getPane();
      return current.paneKind !== "subagent" && !current.capabilities.readOnly ? composerMarker : null;
    },
    get root() {
      return paneHandle.disposed ? null : root;
    },
    get visible() {
      if (paneHandle.disposed) return false;
      return !root.hidden && !root.closest?.("[hidden]");
    },
  };

  if (!isMain) {
    registerSide(paneHandle);
  }

  const resolveFocusTarget = (): unknown => {
    const current = options.getPane();
    if (current.paneKind === "main") {
      const registeredMain = getMain() as Record<string, unknown> | null;
      if (registeredMain && !registeredMain.disposed) {
        if (!registeredMain.mode) registeredMain.mode = "main";
        registeredMain.root = root;
        if (!current.capabilities.readOnly && !registeredMain.composer) {
          registeredMain.composer = composerMarker;
        }
        return registeredMain;
      }
    }
    return paneHandle;
  };

  const handleFocusActivity = () => {
    if (paneHandle.disposed) return;
    setFocused(resolveFocusTarget());
  };

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const listenerOpts: AddEventListenerOptions = controller ? { capture: true, signal: controller.signal } : { capture: true };
  root.addEventListener("pointerdown", handleFocusActivity, listenerOpts);
  root.addEventListener("focusin", handleFocusActivity, listenerOpts);

  return {
    paneHandle,
    dispose: () => {
      if (paneHandle.disposed) return;
      paneHandle.disposed = true;
      if (controller) {
        controller.abort();
      } else {
        root.removeEventListener?.("pointerdown", handleFocusActivity, { capture: true });
        root.removeEventListener?.("focusin", handleFocusActivity, { capture: true });
      }
      if (!isMain) {
        unregisterSide(paneHandle);
      } else if (getFocused() === paneHandle) {
        setFocused(null);
      }
    },
  };
}

export function collectTurnsWithHistoryGap(turns: readonly unknown[] | undefined): ReadonlySet<string> {
  const set = new Set<string>();
  for (const turn of turns ?? []) {
    const rec = turn as Record<string, unknown>;
    if (typeof rec.id === "string" && rec.id && typeof rec.itemsNextCursor === "string" && rec.itemsNextCursor.trim().length > 0) {
      set.add(rec.id);
    }
  }
  return set;
}

export function buildFirstGapItemIdByTurn(turnsWithHistoryGap: ReadonlySet<string>, visibleItems: readonly TranscriptItem[]): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (turnsWithHistoryGap.size === 0) return map;
  // 按 6072e9be6 恢复（LP-0565）：已由活动组 activityHistoryLoad 承载「加载更早的过程记录」的轮次不再在外部重复渲染顶层按钮。
  const turnsHandledByActivity = new Set<string>();
  for (const item of visibleItems) {
    const ext = item as ExtendedTranscriptItem;
    if (ext.activityHistoryLoad?.turnId) turnsHandledByActivity.add(ext.activityHistoryLoad.turnId);
  }
  for (const item of visibleItems) {
    if (!item.turnId || !turnsWithHistoryGap.has(item.turnId) || turnsHandledByActivity.has(item.turnId)) continue;
    if (item.role !== "user" && !map.has(item.turnId)) {
      map.set(item.turnId, item.id);
    }
  }
  for (const item of visibleItems) {
    if (item.turnId && turnsWithHistoryGap.has(item.turnId) && !turnsHandledByActivity.has(item.turnId) && !map.has(item.turnId)) {
      map.set(item.turnId, item.id);
    }
  }
  return map;
}

export function findLastEditableUserMessageId(visibleItems: readonly TranscriptItem[]): string | null {
  for (let i = visibleItems.length - 1; i >= 0; i -= 1) {
    const candidate = visibleItems[i] as ExtendedTranscriptItem | undefined;
    if (
      candidate &&
      candidate.role === "user" &&
      !candidate.outcomeUnknown &&
      candidate.sendStatus !== "unknown" &&
      !candidate.pendingSteering &&
      candidate.questionReplySource !== "claude" &&
      candidate.questionReplySource !== "antigravity"
    ) {
      return candidate.id;
    }
  }
  return null;
}

export function findLastVisibleTurnId(visibleItems: readonly TranscriptItem[]): string | null {
  for (let i = visibleItems.length - 1; i >= 0; i -= 1) {
    const tid = visibleItems[i]?.turnId;
    if (tid) return tid;
  }
  return null;
}

// 按 6072e9be6 恢复（LP-0287）：从 liveSlice 透传 messageEditReady / editableMessage / requests 与原生 messageMetadata.editable。
export function resolveLiveTurnEditFlags(
  liveSlice: {
    readonly thread?: unknown;
    readonly turns?: ReadonlyArray<{ readonly id?: string; readonly items?: readonly unknown[] }>;
  } | null,
  item: TranscriptItem,
): {
  readonly messageEditReady: boolean | undefined;
  readonly editableMessage: { readonly turnId?: string | null; readonly messageId?: string | null } | null | undefined;
  readonly itemEditable: boolean | undefined;
  readonly threadRequestsCount: number;
} {
  const liveThreadEditRec = liveSlice?.thread as {
    readonly capabilities?: { readonly messageEditHistory?: boolean } | null;
    readonly messageEditReady?: boolean;
    readonly editableMessage?: { readonly turnId?: string | null; readonly messageId?: string | null } | null;
    readonly requests?: readonly unknown[];
  } | null;
  const messageEditReady = typeof liveThreadEditRec?.messageEditReady === "boolean" ? liveThreadEditRec.messageEditReady : undefined;
  const editableMessage = liveThreadEditRec && Object.hasOwn(liveThreadEditRec, "editableMessage") ? (liveThreadEditRec.editableMessage ?? null) : undefined;
  const threadRequestsCount = Array.isArray(liveThreadEditRec?.requests) ? liveThreadEditRec.requests.length : 0;
  let itemEditable: boolean | undefined;
  // 按 6072e9be6 恢复（AGY-003 / syncEditableMessageMetadata）：非 messageEditHistory 引擎（如 Antigravity）在详情已带回权威 editableMessage 时，
  // 直接由 editableMessage 同步推导单条可编辑标记，避免 skipInitialHistoryIfFresh 跳过 /api/read/history 或详情先于历史返回时被运行期旧 editable:false 卡死。
  if (item.role === "user" && liveThreadEditRec?.capabilities?.messageEditHistory !== true && editableMessage !== undefined) {
    itemEditable = Boolean(
      editableMessage && editableMessage.messageId === item.id && (!editableMessage.turnId || !item.turnId || editableMessage.turnId === item.turnId),
    );
  } else if (item.role === "user" && Array.isArray(liveSlice?.turns)) {
    const matchedTurn = item.turnId ? liveSlice.turns.find(t => t?.id === item.turnId) : undefined;
    const candidateItems = (matchedTurn?.items ?? liveSlice.turns.flatMap(t => t?.items ?? [])) as ReadonlyArray<{
      readonly id?: string;
      readonly messageMetadata?: { readonly editable?: boolean };
    }>;
    const rawItem = candidateItems.find(it => it?.id === item.id);
    if (typeof rawItem?.messageMetadata?.editable === "boolean") {
      itemEditable = rawItem.messageMetadata.editable;
    }
  }
  return { messageEditReady, editableMessage, itemEditable, threadRequestsCount };
}

export interface ResolvePaneMessageActionsInput {
  readonly item: ExtendedTranscriptItem;
  readonly pane: ConversationPaneIdentity;
  readonly connected?: boolean;
  readonly isRunning?: boolean;
  readonly busy?: boolean;
  readonly stopping?: boolean;
  readonly pending?: boolean;
  readonly compacting?: boolean;
  readonly hasPendingRequests?: boolean;
  readonly editingMessage?: boolean;
  readonly editingQueuedMessage?: boolean;
  readonly isLastUserMessage?: boolean;
  readonly isLastVisibleTurn?: boolean;
  readonly threadCapabilities?: Readonly<Record<string, boolean | undefined>> | null;
  readonly messageEditReady?: boolean | null;
  readonly editableMessage?: { readonly turnId?: string | null; readonly messageId?: string | null } | null;
  readonly itemEditable?: boolean | null;
  readonly threadRequestsCount?: number;
  readonly forkHistorySupported?: boolean;
  readonly forkSupported?: boolean;
  readonly hasEditHandler?: boolean;
  readonly hasForkHandler?: boolean;
  readonly describeMessage?: typeof describeMessageObject;
  readonly evaluateForkGuard?: typeof canForkOrRewind;
}

export function resolveEffectiveEditableTarget(params: {
  readonly isUser: boolean;
  readonly item: ExtendedTranscriptItem;
  readonly itemEditable?: boolean | null;
  readonly editSupported: boolean;
  readonly historyEditSupported: boolean;
  readonly editableMessage?: { readonly turnId?: string | null; readonly messageId?: string | null } | null;
  readonly isLastUserMessage?: boolean;
}): boolean {
  const { isUser, item, itemEditable, editSupported, historyEditSupported, editableMessage, isLastUserMessage } = params;
  if (!isUser) return false;
  const rawMessageMeta = (item as { readonly messageMetadata?: { readonly editable?: boolean } | null }).messageMetadata;
  const explicitEditable = typeof itemEditable === "boolean" ? itemEditable : typeof rawMessageMeta?.editable === "boolean" ? rawMessageMeta.editable : null;
  if (historyEditSupported) {
    return explicitEditable === false ? false : editSupported;
  }
  if (editableMessage !== undefined) {
    if (!editSupported) return false;
    return Boolean(
      editableMessage && editableMessage.messageId === item.id && (!editableMessage.turnId || !item.turnId || editableMessage.turnId === item.turnId),
    );
  }
  if (explicitEditable === false) return false;
  return typeof isLastUserMessage === "boolean" ? isLastUserMessage : editSupported;
}

export function filterVisibleTranscriptItems(items: readonly TranscriptItem[], backend: ConversationPaneIdentity["backend"]) {
  const confirmed = items.filter(item => !item.outcomeUnknown && (item.sendStatus === undefined || shouldShowOptimisticMessageInTranscript(item.sendStatus)));
  const retryChainSummary = collapseTranscriptRetryErrorItems(confirmed, backend);
  const visibleItems =
    retryChainSummary.suppressedErrorItemIds.size > 0 ? confirmed.filter(item => !retryChainSummary.suppressedErrorItemIds.has(item.id)) : confirmed;
  return { visibleItems, retryChainSummary };
}
