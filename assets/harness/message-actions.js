import { activePopup, closePopup, togglePopup } from "./ui/popup.js";
import { formatMessageTimestamp } from "./format.js";

export function nativeMessageSentAtMs(item) {
  const value = item?.sentAtMs ?? item?.messageMetadata?.sentAtMs;
  return Number.isFinite(value) && value > 0 ? value : null;
}

// 严守仓库分层门禁（scripts/check-harness-assets.mjs 禁止 root 层反向依赖 core/）：
// - 生产渲染链路统一由 features/conversation/history-view.js 注入 core/object-capabilities.js::describeMessageObject 作为唯一真源；
// - 下方 fallbackDescribeMessage 仅用于未注入 describeMessage 时的独立单测或外部直调降级兜底，
//   其能力裁决语义（含空消息不可复制、待审批请求禁用分支、三后端编辑/分支差异）须与 core/object-capabilities.js::describeMessageObject 严格同步；
// - 退役条件：待 assets/harness/message-actions.js 从 root 层迁入 features/ 后，直接静态导入 describeMessageObject 并删除本降级实现。
function fallbackDescribeMessage(message, env) {
  const m = message && typeof message === "object" ? message : {};
  const e = env && typeof env === "object" ? env : {};
  const rawRole = typeof m.role === "string" ? m.role.trim().toLowerCase() : "";
  const role = rawRole === "user" || rawRole === "assistant" || rawRole === "system"
    ? rawRole
    : (m.type === "userMessage" ? "user" : (m.type === "agentMessage" ? "assistant" : "system"));
  const backend = e.backend === "claude" || e.backend === "antigravity" || e.backend === "codex"
    ? e.backend
    : "codex";
  const metadata = m.messageMetadata && typeof m.messageMetadata === "object" ? m.messageMetadata : null;
  const status = typeof m.status === "string" ? m.status : "";
  const turnStatus = typeof e.turnStatus === "string"
    ? e.turnStatus
    : (typeof m.turnStatus === "string" ? m.turnStatus : "");
  const streaming = typeof e.streaming === "boolean"
    ? e.streaming
    : (m.streaming === true || status === "inProgress" || status === "running");
  const completed = !streaming && (
    e.completed === true
    || m.completed === true
    || status === "completed"
    || ["completed", "failed", "interrupted"].includes(turnStatus)
    || (role === "user" && e.completed !== false)
  );
  const readOnly = e.readOnly === true;
  const connected = e.connected !== false;
  const sessionAvailable = e.sessionAvailable !== false;
  const turnInProgress = e.turnInProgress === true;
  const inActivity = e.inActivity === true;
  const isSideThread = e.isSideThread === true;
  const isSubagent = e.isSubagent === true;
  const busy = e.busy === true;
  const stopping = e.stopping === true;
  const pending = e.pending === true;
  const compacting = e.compacting === true;
  const hasPendingRequests = e.hasPendingRequests === true;
  const editingMessage = e.editingMessage === true;
  const editingQueuedMessage = e.editingQueuedMessage === true;
  const isLastUserMessage = typeof e.isLastUserMessage === "boolean"
    ? e.isLastUserMessage
    : (typeof m.isLastUserMessage === "boolean"
      ? m.isLastUserMessage
      : (typeof m.editable === "boolean" ? m.editable : metadata?.editable === true));
  const hasCopyableContent = typeof m.hasCopyableContent === "boolean"
    ? m.hasCopyableContent
    : (typeof m.text === "string" ? m.text.length > 0 : true);
  const canCopy = !hasCopyableContent
    ? false
    : (role === "user"
      ? true
      : (role === "assistant" ? (!streaming && completed) : (m.copyable === true && !streaming)));
  const backendEditCapable = typeof e.editSupported === "boolean"
    ? e.editSupported
    : (backend === "codex"
      ? e.capabilities?.messageEdit !== false
      : (e.capabilities?.messageEdit === true && (e.messageEditReady ?? true) === true));
  const canEdit = role === "user"
    && !isSideThread
    && !isSubagent
    && m.remoteDirectSend !== true
    && isLastUserMessage
    && sessionAvailable
    && !readOnly
    && connected
    && !streaming
    && !turnInProgress
    && !compacting
    && !hasPendingRequests
    && !busy
    && !stopping
    && !pending
    && !editingMessage
    && !editingQueuedMessage
    && backendEditCapable;
  const backendForkCapable = typeof e.forkSupported === "boolean"
    ? e.forkSupported
    : (backend === "claude"
      ? e.capabilities?.fork === true
      : e.capabilities?.fork !== false);
  const forkHistorySupported = typeof e.forkHistorySupported === "boolean"
    ? e.forkHistorySupported
    : (e.capabilities?.forkHistory !== false);
  const isLastVisibleTurn = e.isLastVisibleTurn !== false;
  const agyHistoryBlocked = backend === "antigravity"
    && !forkHistorySupported
    && (!isLastVisibleTurn || turnInProgress);
  const turnTerminal = !streaming && (
    completed
    || ["completed", "failed", "interrupted"].includes(turnStatus)
  );
  const turnId = typeof e.turnId === "string" && e.turnId
    ? e.turnId
    : (typeof m.turnId === "string" && m.turnId
      ? m.turnId
      : (typeof metadata?.turnId === "string" && metadata.turnId ? metadata.turnId : null));
  const forkVisible = role === "assistant"
    && !inActivity
    && !isSideThread
    && !isSubagent
    && backendForkCapable
    && Boolean(turnId)
    && turnTerminal
    && !agyHistoryBlocked;
  const forkDisabledByEnv = e.forkDisabled === true
    || !sessionAvailable
    || readOnly
    || !connected
    || busy
    || stopping
    || pending
    || compacting
    || hasPendingRequests
    || editingMessage
    || editingQueuedMessage
    || (backend === "antigravity" && turnInProgress);
  return {
    canCopy,
    canEdit,
    forkVisible,
    forkDisabled: forkVisible ? forkDisabledByEnv : true,
    sentAtMs: nativeMessageSentAtMs(m)
  };
}

export function messageActionState({
  item,
  isLastUserMessage,
  readOnly = false,
  turnInProgress = false,
  editSupported,
  completed = false,
  forkSupported,
  forkDisabled,
  turnId = null,
  describeMessage = null,
  resolveMessageCapabilities = null,
  ...restEnv
} = {}) {
  const metadata = item?.messageMetadata;
  const hasCapabilityEnv = restEnv.backend !== undefined
    || restEnv.capabilities !== undefined
    || restEnv.messageEditReady !== undefined
    || restEnv.forkHistorySupported !== undefined;
  const explicitTurnId = typeof turnId === "string" && turnId ? turnId : null;
  const itemTurnId = typeof item?.turnId === "string" && item.turnId
    ? item.turnId
    : (typeof metadata?.turnId === "string" && metadata.turnId ? metadata.turnId : null);
  // 无论是否传入 backend/capabilities，均保留原消息携带的 item.turnId / messageMetadata.turnId，
  // 避免未传 capability env 时误清空 turnId 导致可分支助手消息被漏判。
  const effectiveTurnId = explicitTurnId ?? itemTurnId;

  // 不强行覆写 hasCopyableContent 或清空 turnId：将原消息正文/能力字段完整交由 describeMessageObject / fallbackDescribeMessage 裁决，
  // 防止空文本消息（text: ""）被误判为 canCopy: true。
  const messageForDescriptor = item && typeof item === "object" ? item : {};
  const env = {
    ...restEnv,
    readOnly,
    turnInProgress,
    completed,
    streaming: typeof restEnv.streaming === "boolean"
      ? restEnv.streaming
      : (completed ? false : (messageForDescriptor.streaming === true || messageForDescriptor.status === "inProgress" || messageForDescriptor.status === "running")),
    ...(typeof isLastUserMessage === "boolean" ? { isLastUserMessage } : {}),
    ...(typeof editSupported === "boolean"
      ? { editSupported }
      : (!hasCapabilityEnv ? { editSupported: true } : {})),
    ...(typeof forkSupported === "boolean"
      ? { forkSupported }
      : (!hasCapabilityEnv ? { forkSupported: false } : {})),
    ...(typeof forkDisabled === "boolean" ? { forkDisabled } : {}),
    turnId: effectiveTurnId
  };

  // ARCH-005 生产接入：优先使用由 features 层注入的 core/object-capabilities.js::describeMessageObject，
  // 未注入时走纯 root 兜底，保持返回键集合、默认参数语义与三后端/只读/分支禁用联动 100% 一致。
  const describer = typeof describeMessage === "function"
    ? describeMessage
    : (typeof resolveMessageCapabilities === "function" ? resolveMessageCapabilities : fallbackDescribeMessage);
  const descriptor = describer(messageForDescriptor, env);
  const canFork = Boolean(descriptor?.forkVisible) && Boolean(effectiveTurnId);
  const resolvedForkDisabled = typeof forkDisabled === "boolean"
    ? forkDisabled
    : (canFork ? Boolean(descriptor?.forkDisabled) : false);
  return {
    canCopy: Boolean(descriptor?.canCopy),
    canEdit: Boolean(descriptor?.canEdit),
    canFork,
    forkDisabled: resolvedForkDisabled,
    forkTurnId: canFork ? effectiveTurnId : explicitTurnId,
    sentAtMs: descriptor?.sentAtMs ?? nativeMessageSentAtMs(item),
    messageId: typeof metadata?.messageId === "string" ? metadata.messageId : null,
    turnId: typeof metadata?.turnId === "string" ? metadata.turnId : null
  };
}

export function renderMessageActions(root, item, options, callbacks) {
  const state = messageActionState({ item, ...options });
  const timestamp = formatMessageTimestamp(state.sentAtMs, options.nowMs);
  const user = item?.type === "userMessage" || item?.role === "user";
  const trigger = user ? root.querySelector(".user-bubble") : null;
  // 将相对时间文本纳入缓存签名，避免跨本地 0 点或跨 7 天重绘时沿用过期文案。
  const signature = JSON.stringify([state, timestamp?.text ?? null, options.threadId, options.inActivity]);
  const previous = root.messageActionBinding;
  if (previous?.signature === signature && previous.trigger === trigger && previous.space.isConnected) {
    previous.item = item;
    return;
  }
  previous?.dispose();
  if (options.inActivity && !user || !state.canCopy && !state.canEdit && !state.canFork && timestamp == null) return;

  const document = root.ownerDocument;
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const space = element("div", "message-action-space");
  const panel = element("div", `message-actions${user ? " user-message-action" : ""}`);
  panel.setAttribute("aria-label", "消息操作");
  const binding = {
    item, signature, trigger, space, panel,
    dispose() {
      if (activePopup?.trigger === binding.more) closePopup();
      space.remove();
      if (root.messageActionBinding === binding) delete root.messageActionBinding;
    }
  };
  root.messageActionBinding = binding;
  const action = (name, label, handler) => {
    const button = element("button", "message-action-button");
    button.type = "button"; button.title = label; button.setAttribute("aria-label", label);
    button.append(callbacks.icon(name));
    button.onclick = () => handler(binding.item);
    return button;
  };
  const time = timestamp == null ? null : element("time", "message-time", timestamp.text);
  if (time) {
    time.dateTime = timestamp.iso;
    time.title = timestamp.title;
  }
  if (user && time) panel.append(time);
  if (state.canCopy) panel.append(action("copy", user ? "复制用户消息" : "复制回复", callbacks.copy));
  if (state.canEdit) panel.append(action("edit", "编辑并再次发送", callbacks.edit));
  if (state.canFork) {
    // 用户要求仅通过回复下方 ⋯ 菜单提供“分支到新聊天”（输入区 /fork 已统一移除）；不支持的侧边/子智能体不创建按钮。
    const more = action("more", "更多操作", () => togglePopup(more));
    more.classList.add("message-more-button");
    more.setAttribute("aria-haspopup", "menu"); more.setAttribute("aria-expanded", "false");
    more.menuOptions = [{ value: "fork", label: "分支到新聊天", icon: "fork",
      disabled: state.forkDisabled, action: () => callbacks.fork(state.forkTurnId) }];
    binding.more = more;
    panel.append(more);
  }
  if (!user && time) panel.append(time);
  space.append(panel); root.append(space);
}
