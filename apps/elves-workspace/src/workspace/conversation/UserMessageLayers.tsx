import { Icon, PopoverMenu, type PopoverMenuItem, cn } from "@elves/ui";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { buildMessageMenuDescriptors, describeMessageObject } from "../../../../../assets/harness/core/object-capabilities.js";
import { formatMessageTimestamp } from "../../../../../assets/harness/format.js";
import { messageActionState } from "../../protocol/messages/message-actions";
import type { ConversationPaneIdentity, TranscriptItem } from "./conversationModel";
import type { ExtendedTranscriptItem } from "./UserMessageLayerParts";

export {
  type EvaluatedMessageContextMenu,
  type ExtendedTranscriptItem,
  NON_MESSAGE_MENU_TARGET_SELECTOR,
  type QuestionReplyEntry,
  type ReconnectingStatusInfo,
  UserFileAttachmentsStrip,
  type UserFileCapsuleEntry,
  type UserMissingImagePlaceholder,
  buildBodySelectionMenuItems,
  collectUserFileCapsules,
  evaluateMessageContextMenuEvent,
  readSelectionWithinNode,
  resolveContextMenuAnchorPoint,
  resolveMarkdownVideoTarget,
  resolveQuoteIconMeta,
  resolveStaticQuoteDisplayText,
} from "./UserMessageLayerParts";

export interface ConversationMessageActionCapabilities {
  readonly canCopy: boolean;
  readonly copyDisabledReason: string;
  readonly canQuote: boolean;
  readonly canEdit: boolean;
  readonly canFork: boolean;
  readonly forkVisible: boolean;
  readonly forkDisabled: boolean;
  readonly forkDisabledReason: string;
  readonly canRewind: boolean;
  readonly sentAtMs: number | null;
  readonly disabledReasons: Readonly<Record<string, string>>;
}

export const MessageActionCapabilitiesContext = createContext<ConversationMessageActionCapabilities | null>(null);

export interface ResolveConversationMessageActionsInput {
  readonly item: ExtendedTranscriptItem;
  readonly pane: ConversationPaneIdentity;
  readonly connected?: boolean;
  readonly isRunning?: boolean;
  readonly compacting?: boolean;
  readonly hasPendingRequests?: boolean;
  readonly isLastUserMessage?: boolean;
  readonly isLastVisibleTurn?: boolean;
  readonly editingMessage?: boolean;
  readonly editingQueuedMessage?: boolean;
  readonly forkSupported?: boolean;
  readonly rewindSupported?: boolean;
  readonly hasEditHandler?: boolean;
  readonly hasForkHandler?: boolean;
  readonly describeMessage?: typeof describeMessageObject;
}

export interface ConversationMessageMenuHandlers {
  readonly placement?: "all" | "inline" | "overflow";
  readonly includeDisabled?: boolean;
  readonly onCopy?: (msg: unknown) => void;
  readonly onQuote?: (msg: unknown) => void;
  readonly onEdit?: (msg: unknown) => void;
  readonly onFork?: (turnId: string | null, msg: unknown) => void;
  readonly onRewind?: (msg: unknown) => void;
}

export interface BuildConversationMessageMenuInput extends ResolveConversationMessageActionsInput {
  readonly handlers?: ConversationMessageMenuHandlers;
}

function buildMessageCapabilityArgs(input: ResolveConversationMessageActionsInput) {
  const {
    item,
    pane,
    connected = true,
    isRunning = false,
    compacting = false,
    hasPendingRequests = false,
    isLastUserMessage,
    isLastVisibleTurn = true,
    editingMessage = false,
    editingQueuedMessage = false,
    forkSupported: explicitForkSupported,
    rewindSupported,
  } = input;
  const isUser = item.role === "user";
  const isPendingSteering = isUser && item.pendingSteering === true;
  const isAntigravity = pane.backend === "antigravity";
  const hasCopyableContent = Boolean(item.text || (item.questionReplies && item.questionReplies.length > 0) || item.errorMessage || item.errorPayload?.message);
  const editSupported =
    !pane.capabilities.readOnly && pane.capabilities.canEditMessages && !item.outcomeUnknown && item.sendStatus !== "unknown" && !isPendingSteering;
  const forkSupported =
    typeof explicitForkSupported === "boolean"
      ? explicitForkSupported
      : pane.paneKind === "main" && (pane.backend === "codex" ? item.canForkTurn !== false : isAntigravity && item.canForkTurn === true);

  const messageForDescriptor = {
    ...item,
    type: isUser ? "userMessage" : item.role === "assistant" ? "agentMessage" : item.role,
    hasCopyableContent,
    ...(typeof item.createdAtMs === "number" ? { sentAtMs: item.createdAtMs } : {}),
  };

  const env = {
    backend: pane.backend,
    readOnly: pane.capabilities.readOnly,
    connected,
    sessionAvailable: Boolean(pane.threadId),
    inActivity: !isUser && item.isCommentary === true,
    isSideThread: pane.paneKind === "side",
    isSubagent: pane.paneKind === "subagent",
    streaming: isUser ? false : item.streaming === true,
    completed: isUser ? true : item.streaming !== true,
    turnInProgress: isAntigravity ? isRunning : false,
    compacting,
    hasPendingRequests,
    editingMessage,
    editingQueuedMessage,
    isLastUserMessage: typeof isLastUserMessage === "boolean" ? isLastUserMessage : isUser && editSupported,
    isLastVisibleTurn,
    editSupported,
    forkSupported,
    ...(typeof rewindSupported === "boolean" ? { rewindSupported } : {}),
    quoteSupported: pane.capabilities.canQuote,
    turnId: item.turnId ?? null,
  };

  return { messageForDescriptor, env };
}

/**
 * 按 6072e9be6 恢复（LP-0110、LP-0412）：旧位置 assets/harness/core/object-capabilities.js:1058-1205 & features/conversation/history-view.js:685-720；
 * React 生产渲染链路统一经 protocol/messages/message-actions.ts::messageActionState -> core/object-capabilities.js::describeMessageObject
 * 单源裁决用户/助手/系统消息的复制、引用、编辑、分支、回溯可见态、禁用态与中文禁用原因。
 */
export function resolveConversationMessageActions(input: ResolveConversationMessageActionsInput): ConversationMessageActionCapabilities {
  const { hasEditHandler = false, hasForkHandler = false, describeMessage = describeMessageObject } = input;
  const { messageForDescriptor, env } = buildMessageCapabilityArgs(input);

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

  const disabledReasons = capturedDisabledReasons;
  const forkVisible = Boolean(state.canFork) && hasForkHandler;
  const forkDisabled = forkVisible ? Boolean(state.forkDisabled) : true;
  return {
    canCopy: Boolean(state.canCopy),
    copyDisabledReason: disabledReasons.copy ?? "",
    canQuote: capturedCanQuote,
    canEdit: Boolean(state.canEdit) && hasEditHandler,
    canFork: forkVisible && !forkDisabled,
    forkVisible,
    forkDisabled,
    forkDisabledReason: disabledReasons.fork ?? "",
    canRewind: capturedCanRewind,
    sentAtMs: typeof state.sentAtMs === "number" && Number.isFinite(state.sentAtMs) ? state.sentAtMs : null,
    disabledReasons,
  };
}

/**
 * 按 6072e9be6 恢复（LP-0413）：旧位置 assets/harness/core/object-capabilities.js:1315-1395；
 * 统一委托 buildMessageMenuDescriptors 生成消息动作/菜单描述符（复制、引用消息、编辑、分支到新聊天、回溯到此消息）。
 */
export function buildConversationMessageMenuDescriptors(input: BuildConversationMessageMenuInput) {
  const { messageForDescriptor, env } = buildMessageCapabilityArgs(input);
  return buildMessageMenuDescriptors(messageForDescriptor, env, input.handlers);
}

function useMidnightTimestampTick(enabled: boolean): number {
  const [tickNowMs, setTickNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!enabled) return;
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1, 0);
    const delayMs = Math.max(1000, nextMidnight.getTime() - now.getTime());
    const timer = setTimeout(() => setTickNowMs(Date.now()), delayMs);
    return () => clearTimeout(timer);
  }, [enabled, tickNowMs]);

  return tickNowMs;
}

function resolveAssistantHoverActionsState({
  isUser,
  effectiveForkVisible,
  hasForkHandler,
  hasTimestamp,
  menuOpen,
  opacityTransitionClass,
  hoverRevealClass,
}: {
  readonly isUser: boolean;
  readonly effectiveForkVisible: boolean;
  readonly hasForkHandler: boolean;
  readonly hasTimestamp: boolean;
  readonly menuOpen: boolean;
  readonly opacityTransitionClass: string;
  readonly hoverRevealClass: string;
}): {
  readonly showForkMenu: boolean;
  readonly showAssistantHoverWrap: boolean;
  readonly wrapperClassName: string;
} {
  const showForkMenu = effectiveForkVisible && hasForkHandler;
  const showAssistantHoverWrap = !isUser && (showForkMenu || hasTimestamp);
  return {
    showForkMenu,
    showAssistantHoverWrap,
    wrapperClassName: cn("inline-flex items-center", opacityTransitionClass, menuOpen ? "opacity-100" : hoverRevealClass),
  };
}

/**
 * 消息底部操作栏（.message-action-space / .message-actions，对齐 message-actions.js:74-136 & conversation.css:989,997,1007）：
 * - 用户要求相邻图标可见图形净距视觉对齐“图标到日期”的净距（gap:0，按钮宽 26px / 移动 28px，紧邻按钮一侧的 .message-time 留白 7px / 移动 8px）；
 * - 用户要求（UI-003，conversation.css:997,1007）：悬停消息操作栏与回复 ⋯ 按钮仅在悬停、菜单展开或键盘导航态 :focus-visible 下可见，
 *   避免鼠标点完复制/编辑移开后仍因 :focus-within 滞留不消失；触屏始终可见；
 * - 用户要求仅通过回复下方 ⋯ 菜单提供“分支到新聊天”（输入区 /fork 已统一移除）；不支持的侧边/子智能体不创建按钮。（LP-0625 按 6072e9be6 恢复）
 */
export function MessageActionBar({
  item,
  isUser,
  canCopy,
  canEdit,
  canFork,
  forkDisabled,
  forkDisabledReason,
  nowMs,
  onCopy,
  onEdit,
  onFork,
}: {
  readonly item: TranscriptItem;
  readonly isUser: boolean;
  readonly canCopy: boolean;
  readonly canEdit: boolean;
  readonly canFork: boolean;
  readonly forkDisabled?: boolean;
  readonly forkDisabledReason?: string;
  /** 按 6072e9be6 恢复（LP-0625）：可选当前毫秒时间戳；未传时在本地 0 点自动触发刷新，避免跨日/跨周沿用过期相对时间。 */
  readonly nowMs?: number;
  readonly onCopy: () => void;
  readonly onEdit?: () => void;
  readonly onFork?: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const contextCaps = useContext(MessageActionCapabilitiesContext);
  const effectiveSentAtMs = contextCaps?.sentAtMs ?? item.createdAtMs;
  const shouldTickMidnight = nowMs === undefined && typeof effectiveSentAtMs === "number" && Number.isFinite(effectiveSentAtMs);
  const midnightTickNowMs = useMidnightTimestampTick(shouldTickMidnight);
  const effectiveNowMs = nowMs ?? midnightTickNowMs;
  // 按 6072e9be6 恢复（LP-0625）：旧位置 assets/harness/features/messages/message-actions.js:76-80；
  // 将相对时间依赖与当前日期锚点纳入记忆化，确保跨本地 0 点与跨周重绘即时刷新。
  const timestamp = useMemo(() => formatMessageTimestamp(effectiveSentAtMs, effectiveNowMs), [effectiveSentAtMs, effectiveNowMs]);

  const effectiveCanCopy = contextCaps ? contextCaps.canCopy : canCopy;
  const effectiveCanEdit = contextCaps ? contextCaps.canEdit : canEdit;
  const effectiveForkVisible = contextCaps ? contextCaps.forkVisible : canFork;
  const effectiveForkDisabled = forkDisabled !== undefined ? forkDisabled : contextCaps ? contextCaps.forkDisabled : false;
  const effectiveForkDisabledReason = forkDisabledReason ?? contextCaps?.forkDisabledReason ?? "";

  const hasVisibleActionContent = effectiveCanCopy || effectiveCanEdit || effectiveForkVisible || Boolean(timestamp);
  // 阶段 1（1-4 ②）：助手回复流式输出期间预先保留操作栏高度（桌面 28px / 触屏与 <=760px 32px，跟随 --control-inline-size），
  // 输出结束时只做纯 opacity 淡入，消除回答结束瞬间整页上移 28~32px。
  const reserveStreamingSpace = !isUser && item.streaming === true && !hasVisibleActionContent;
  if (!hasVisibleActionContent && !reserveStreamingSpace) return null;

  const hasButtons = effectiveCanCopy || effectiveCanEdit || effectiveForkVisible;
  // 按 6072e9be6 恢复（LP-0413、LP-0625）：旧位置 assets/harness/core/object-capabilities.js:1366-1377 & features/messages/message-actions.js:124-130；
  // 助手回复 ⋯ 溢出菜单统一由 buildMessageMenuDescriptors 生成描述符并透传 disabled / disabledReason。
  const forkMenuItems: PopoverMenuItem[] = effectiveForkVisible
    ? buildMessageMenuDescriptors(
        {
          ...item,
          type: isUser ? "userMessage" : "agentMessage",
          turnId: item.turnId ?? "turn-action",
        },
        {
          completed: true,
          streaming: false,
          inActivity: false,
          isSideThread: false,
          isSubagent: false,
          forkSupported: true,
          forkDisabled: effectiveForkDisabled,
          turnId: item.turnId ?? "turn-action",
        },
        {
          placement: "overflow",
          onFork: () => {
            if (effectiveForkDisabled) return;
            setMenuOpen(false);
            onFork?.();
          },
        },
      ).map(desc => ({
        id: "fork-turn",
        label: desc.label,
        // 按 v0.1.3 基线还原（UIP-0149）：助手回复 ⋯ 菜单「分支到新聊天」图标尺寸 13px×13px（外层 .menu-icon 保持 1em 缩放，桌面与手机共用）
        icon: <Icon name="gitBranch" size="13px" />,
        disabled: Boolean(desc.disabled),
        description: desc.disabled ? effectiveForkDisabledReason || desc.disabledReason || undefined : undefined,
        onSelect: () => {
          if (desc.disabled) return;
          desc.action?.();
        },
      }))
    : [];

  // 用户要求（6072e9be6:conversation.css:4,988-1058；UI-045 单一真源收口）：
  // - 按钮宽 26px（移动端表面 28px）、高跟随 --control-inline-size（桌面 28px / 移动 32px），gap:0，按下 opacity 0.65，无悬停灰底；
  // - 相邻图标可见图形净距视觉对齐“图标到日期”的净距：紧邻按钮一侧的 .message-time 补齐单侧留白 7px（移动端 8px）；
  // - PC 端助手回复底部复制按钮常显，⋯ 与时间随整条消息悬停/菜单展开/键盘焦点显现；用户操作栏随悬停/键盘焦点显现；移动端表面（surface-mobile）常显。
  const actionBtnClass =
    "message-action-button elves-focus-ring grid h-[var(--control-inline-size,28px)] w-[26px] surface-mobile:w-[28px] cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-muted hover:text-fg active:opacity-65 focus-visible:opacity-100";

  // 按 v0.1.3 基线还原（UIP-0144、UIP-0147）：显隐透明度过渡统一为 opacity 150ms ease（非 Tailwind 默认 cubic-bezier）
  const opacityTransitionClass = "transition-[opacity] duration-150 ease-[ease] motion-reduce:transition-none";

  const hoverRevealClass =
    "opacity-0 surface-desktop:group-hover/msg:opacity-100 group-has-[:focus-visible]/msg:opacity-100 has-[:focus-visible]:opacity-100 focus-visible:opacity-100 surface-mobile:opacity-100";

  const hoverActionsState = resolveAssistantHoverActionsState({
    isUser,
    effectiveForkVisible,
    hasForkHandler: Boolean(onFork),
    hasTimestamp: Boolean(timestamp),
    menuOpen,
    opacityTransitionClass,
    hoverRevealClass,
  });

  const forkPopoverNode =
    hoverActionsState.showForkMenu && onFork ? (
      <PopoverMenu
        items={forkMenuItems}
        open={menuOpen}
        onOpenChange={setMenuOpen}
        side="bottom"
        // 用户要求（2026-12-23）：将助手回复 ⋯「分支到新聊天」菜单宽度由默认 200px 调整为 180px（窄屏仍受 calc(100vw - 16px) 约束，桌面与手机共用）。
        menuWidth={180}
        // 按 v0.1.3 基线还原（UIP-0148 / UIP-0162，baseline-src message-actions.js:87-94 & ui/popup.js:225-245）：
        // 助手回复 ⋯ 弹层菜单无障碍名称为「更多操作」并配合 PopoverMenu 仅暴露单层 role="menu"（1 条「分支到新聊天」菜单项，桌面与手机共用）
        menuLabel="更多操作"
        trigger={
          <button
            type="button"
            data-action="more"
            data-role="message-more-button"
            data-fork-disabled={effectiveForkDisabled ? "true" : "false"}
            title="更多操作"
            aria-label="更多操作"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            className={cn(actionBtnClass, "message-more-button")}
          >
            <Icon name="moreHorizontal" size={16} />
          </button>
        }
      />
    ) : null;

  return (
    <div
      data-role="message-action-space"
      // 按 v0.1.3 基线还原（UIP-0143、UIP-0145）：外层 .message-action-space 恢复块级占位，避免把 .message-actions 压缩为内容宽
      className="message-action-space block min-h-[var(--control-inline-size,28px)] w-full"
    >
      <div
        data-role="message-actions"
        data-menu-open={menuOpen ? "true" : "false"}
        data-streaming-placeholder={reserveStreamingSpace ? "true" : undefined}
        aria-label={reserveStreamingSpace ? undefined : "消息操作"}
        aria-hidden={reserveStreamingSpace ? "true" : undefined}
        className={cn(
          // 阶段 1（1-4 ②）：.message-actions 保持块级整行占位（桌面 28px / 触屏 32px）；
          // 助手消息流式占位态 opacity-0 禁交互，结束时在同节点纯 opacity 150ms ease 淡入（prefers-reduced-motion 下归零）并继承 1.625 行高。
          "message-actions flex w-full min-w-0 min-h-[var(--control-inline-size,28px)] items-center gap-0 text-[0.78571rem] text-muted select-none [-webkit-user-select:none]",
          !isUser && cn("leading-[1.625]", opacityTransitionClass, reserveStreamingSpace ? "pointer-events-none opacity-0" : "opacity-100"),
          isUser &&
            cn(
              "user-message-action justify-end",
              opacityTransitionClass,
              menuOpen
                ? "opacity-100"
                : "opacity-0 surface-desktop:group-hover/msg:opacity-100 group-has-[:focus-visible]/msg:opacity-100 surface-mobile:opacity-100",
            ),
        )}
      >
        {isUser && timestamp ? (
          <time
            dateTime={timestamp.iso}
            title={timestamp.title}
            className={cn("message-time whitespace-nowrap tabular-nums text-muted", hasButtons && "mr-[7px] surface-mobile:mr-2")}
          >
            {timestamp.text}
          </time>
        ) : null}

        {/* 按 6072e9be6 保持（LP-0216 / message-actions.js:109 & 16-ws-binary-media-collapsed.case.mjs:2152）：消息底部纯图标操作按钮须保留 title 与 aria-label。 */}
        {effectiveCanCopy ? (
          <button
            type="button"
            data-action="copy"
            title={isUser ? "复制用户消息" : "复制回复"}
            aria-label={isUser ? "复制用户消息" : "复制回复"}
            onClick={onCopy}
            className={actionBtnClass}
          >
            {/* 对齐 6072e9be6 conversation.css:1006：消息操作栏图标统一 16px。 */}
            <Icon name="copy" size={16} />
          </button>
        ) : null}

        {effectiveCanEdit && onEdit ? (
          <button type="button" data-action="edit" title="编辑并再次发送" aria-label="编辑并再次发送" onClick={onEdit} className={actionBtnClass}>
            {/* 对齐 6072e9be6 conversation.css:1006：消息操作栏编辑图标统一 16px。 */}
            <Icon name="edit" size={16} />
          </button>
        ) : null}

        {isUser ? forkPopoverNode : null}

        {/* 阶段 4（4-8 / UI-044）：助手回复底部 ⋯ 按钮与时间戳合并入单一 <span data-role="message-hover-actions"> 承载透明度过渡，
            移除内层按钮与 <time> 原有的 opacityTransitionClass 与 hoverRevealClass，避免悬停同时激活 2 个 ActiveOpacityAnimation 碎片合成层。 */}
        {hoverActionsState.showAssistantHoverWrap ? (
          <span data-role="message-hover-actions" className={hoverActionsState.wrapperClassName}>
            {forkPopoverNode}
            {timestamp ? (
              <time
                dateTime={timestamp.iso}
                title={timestamp.title}
                className={cn("message-time whitespace-nowrap tabular-nums text-muted", hasButtons && "ml-[7px] surface-mobile:ml-2")}
              >
                {timestamp.text}
              </time>
            ) : null}
          </span>
        ) : null}
      </div>
    </div>
  );
}
