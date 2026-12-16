import { describeMessageObject, resolveMessageSentAtMs } from "../../../../../assets/harness/core/object-capabilities.js";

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
}: any = {}): any {
  const metadata: any = item?.messageMetadata;
  const hasCapabilityEnv: any =
    restEnv.backend !== undefined || restEnv.capabilities !== undefined || restEnv.messageEditReady !== undefined || restEnv.forkHistorySupported !== undefined;
  const explicitTurnId: any = typeof turnId === "string" && turnId ? turnId : null;
  const itemTurnId: any =
    typeof item?.turnId === "string" && item.turnId ? item.turnId : typeof metadata?.turnId === "string" && metadata.turnId ? metadata.turnId : null;
  // 无论是否传入 backend/capabilities，均保留原消息携带的 item.turnId / messageMetadata.turnId，
  // 避免未传 capability env 时误清空 turnId 导致可分支助手消息被漏判。
  const effectiveTurnId: any = explicitTurnId ?? itemTurnId;

  // 不强行覆写 hasCopyableContent 或清空 turnId：将原消息正文/能力字段完整交由 core/object-capabilities.js::describeMessageObject 裁决，
  // 防止空文本消息（text: ""）被误判为 canCopy: true。
  const messageForDescriptor: any = item && typeof item === "object" ? item : {};
  const env: any = {
    ...restEnv,
    readOnly,
    turnInProgress,
    completed,
    streaming:
      typeof restEnv.streaming === "boolean"
        ? restEnv.streaming
        : completed
          ? false
          : messageForDescriptor.streaming === true || messageForDescriptor.status === "inProgress" || messageForDescriptor.status === "running",
    ...(typeof isLastUserMessage === "boolean" ? { isLastUserMessage } : {}),
    ...(typeof editSupported === "boolean" ? { editSupported } : !hasCapabilityEnv ? { editSupported: true } : {}),
    ...(typeof forkSupported === "boolean" ? { forkSupported } : !hasCapabilityEnv ? { forkSupported: false } : {}),
    ...(typeof forkDisabled === "boolean" ? { forkDisabled } : {}),
    turnId: effectiveTurnId,
  };

  // ARCH-005 / ARCH-R12：本模块已迁入 features/messages/，直接静态导入 core/object-capabilities.js::describeMessageObject 作为唯一真源，
  // 已彻底删除旧 root 层 fallbackDescribeMessage 重复副本。
  const describer: any =
    typeof describeMessage === "function"
      ? describeMessage
      : typeof resolveMessageCapabilities === "function"
        ? resolveMessageCapabilities
        : describeMessageObject;
  const descriptor: any = describer(messageForDescriptor, env);
  const canFork: any = Boolean(descriptor?.forkVisible) && Boolean(effectiveTurnId);
  const resolvedForkDisabled: any = typeof forkDisabled === "boolean" ? forkDisabled : canFork ? Boolean(descriptor?.forkDisabled) : false;
  return {
    canCopy: Boolean(descriptor?.canCopy),
    canEdit: Boolean(descriptor?.canEdit),
    canFork,
    forkDisabled: resolvedForkDisabled,
    forkTurnId: canFork ? effectiveTurnId : explicitTurnId,
    sentAtMs: descriptor?.sentAtMs ?? resolveMessageSentAtMs(item),
    messageId: typeof metadata?.messageId === "string" ? metadata.messageId : null,
    turnId: typeof metadata?.turnId === "string" ? metadata.turnId : null,
  };
}
