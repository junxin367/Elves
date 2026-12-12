import { activePopup, closePopup, togglePopup } from "../../ui/popup.js";
import { formatMessageTimestamp } from "../../format.js";
import { describeMessageObject } from "../../core/object-capabilities.js";

export function nativeMessageSentAtMs(item) {
  const value = item?.sentAtMs ?? item?.messageMetadata?.sentAtMs;
  return Number.isFinite(value) && value > 0 ? value : null;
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
  const hasCapabilityEnv =
    restEnv.backend !== undefined ||
    restEnv.capabilities !== undefined ||
    restEnv.messageEditReady !== undefined ||
    restEnv.forkHistorySupported !== undefined;
  const explicitTurnId = typeof turnId === "string" && turnId ? turnId : null;
  const itemTurnId =
    typeof item?.turnId === "string" && item.turnId
      ? item.turnId
      : typeof metadata?.turnId === "string" && metadata.turnId
        ? metadata.turnId
        : null;
  // 无论是否传入 backend/capabilities，均保留原消息携带的 item.turnId / messageMetadata.turnId，
  // 避免未传 capability env 时误清空 turnId 导致可分支助手消息被漏判。
  const effectiveTurnId = explicitTurnId ?? itemTurnId;

  // 不强行覆写 hasCopyableContent 或清空 turnId：将原消息正文/能力字段完整交由 core/object-capabilities.js::describeMessageObject 裁决，
  // 防止空文本消息（text: ""）被误判为 canCopy: true。
  const messageForDescriptor = item && typeof item === "object" ? item : {};
  const env = {
    ...restEnv,
    readOnly,
    turnInProgress,
    completed,
    streaming:
      typeof restEnv.streaming === "boolean"
        ? restEnv.streaming
        : completed
          ? false
          : messageForDescriptor.streaming === true ||
            messageForDescriptor.status === "inProgress" ||
            messageForDescriptor.status === "running",
    ...(typeof isLastUserMessage === "boolean" ? { isLastUserMessage } : {}),
    ...(typeof editSupported === "boolean" ? { editSupported } : !hasCapabilityEnv ? { editSupported: true } : {}),
    ...(typeof forkSupported === "boolean" ? { forkSupported } : !hasCapabilityEnv ? { forkSupported: false } : {}),
    ...(typeof forkDisabled === "boolean" ? { forkDisabled } : {}),
    turnId: effectiveTurnId,
  };

  // ARCH-005 / ARCH-R12：本模块已迁入 features/messages/，直接静态导入 core/object-capabilities.js::describeMessageObject 作为唯一真源，
  // 已彻底删除旧 root 层 fallbackDescribeMessage 重复副本。
  const describer =
    typeof describeMessage === "function"
      ? describeMessage
      : typeof resolveMessageCapabilities === "function"
        ? resolveMessageCapabilities
        : describeMessageObject;
  const descriptor = describer(messageForDescriptor, env);
  const canFork = Boolean(descriptor?.forkVisible) && Boolean(effectiveTurnId);
  const resolvedForkDisabled = typeof forkDisabled === "boolean" ? forkDisabled : canFork ? Boolean(descriptor?.forkDisabled) : false;
  return {
    canCopy: Boolean(descriptor?.canCopy),
    canEdit: Boolean(descriptor?.canEdit),
    canFork,
    forkDisabled: resolvedForkDisabled,
    forkTurnId: canFork ? effectiveTurnId : explicitTurnId,
    sentAtMs: descriptor?.sentAtMs ?? nativeMessageSentAtMs(item),
    messageId: typeof metadata?.messageId === "string" ? metadata.messageId : null,
    turnId: typeof metadata?.turnId === "string" ? metadata.turnId : null,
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
  if ((options.inActivity && !user) || (!state.canCopy && !state.canEdit && !state.canFork && timestamp == null)) return;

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
    item,
    signature,
    trigger,
    space,
    panel,
    dispose() {
      if (activePopup?.trigger === binding.more) closePopup();
      space.remove();
      if (root.messageActionBinding === binding) delete root.messageActionBinding;
    },
  };
  root.messageActionBinding = binding;
  const action = (name, label, handler) => {
    const button = element("button", "message-action-button");
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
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
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    more.menuOptions = [
      { value: "fork", label: "分支到新聊天", icon: "fork", disabled: state.forkDisabled, action: () => callbacks.fork(state.forkTurnId) },
    ];
    binding.more = more;
    panel.append(more);
  }
  if (!user && time) panel.append(time);
  space.append(panel);
  root.append(space);
}
