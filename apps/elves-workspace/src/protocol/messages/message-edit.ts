import { isMentionOwnedByInlineFileMentions } from "../../../../../assets/harness/features/composer/file-mentions.js";
import { isGoalSlashPrompt, isMentionOwnedByWorkspaceQuotes, reconcileInlineQuotesForPlainEdit } from "../../../../../assets/harness/features/quotes/model.js";
import { scheduleMessages, updateComposer } from "../core/actions";
import { readMainSessionState } from "../core/pane-registry";
import { getBusy, session } from "../core/state";
import { randomId } from "../core/util";
import { acceptedSendItem, pending } from "../conversation/pending-state";
import { sentMessageIdentities } from "../queue/sent-display";
import { receiptForPayload } from "../conversation/receipt-registry";
import { claudeThreadId, privateInputScope } from "../session/capabilities";
import { notice } from "../ui/host-hooks";
import { clearAllWaveWatermarks, clearWaveWatermarksForThread } from "../../workspace/waveLifecycleModel";

export interface MessageEditOnboardingState {
  readonly message?: string;
  readonly command?: string;
  readonly instanceLabel?: string;
  readonly launching?: boolean;
  readonly launched?: boolean;
  readonly launchError?: string;
  readonly revealCommand?: boolean;
}

export interface MessageEditOnboardingView {
  readonly canLaunchTerminal: boolean;
  readonly text: string;
  readonly showCommand: boolean;
  readonly command: string;
  readonly showOpenButton: boolean;
  readonly openDisabled: boolean;
  readonly openBusy: boolean;
  readonly openBusyLabel: string;
  readonly showCopyButton: boolean;
  readonly copyVariant: "text" | "secondary";
  readonly showActions: boolean;
}

export interface MessageEditCapabilities {
  readonly messageEditHistory?: boolean;
  readonly messageEditRevertsFiles?: boolean;
  readonly messageEditModelSettings?: boolean;
  readonly agyOnboardingTerminal?: boolean;
}

export interface MessageEditPreservedAttachmentsInput {
  readonly backend?: string | null;
  readonly threadId?: string | null;
  readonly originalText?: string;
  readonly threadCwd?: string;
  readonly quotedReferences?: readonly unknown[];
  readonly content?: readonly { readonly type?: string; readonly path?: string }[];
  readonly fileAttachments?: readonly { readonly path?: string; readonly kind?: string }[];
  readonly attachments?: readonly { readonly path?: string; readonly kind?: string }[];
  readonly media?: readonly unknown[];
  readonly remoteImages?: readonly unknown[];
  readonly remoteVideos?: readonly unknown[];
}

export interface MessageEditInlineQuoteLike {
  readonly id?: string;
  readonly kind?: string;
  readonly text?: string;
  readonly placement?: string;
  readonly promptRange?: readonly [number, number];
}

export interface MessageEditStateInput<TInlineQuote extends MessageEditInlineQuoteLike = MessageEditInlineQuoteLike>
  extends MessageEditPreservedAttachmentsInput {
  readonly text: string;
  readonly quotes?: readonly unknown[];
  readonly inlineQuotes?: readonly TInlineQuote[];
  readonly selectedModel?: string | null;
  readonly selectedEffort?: string | null;
  readonly threadModel?: string | null;
  readonly threadReasoningEffort?: string | null;
  readonly supportsMessageEditModelSettings?: boolean;
  readonly submitting?: boolean;
  readonly pending?: boolean;
  readonly locked?: boolean;
  readonly unavailable?: boolean;
  readonly error?: string | null;
  readonly progressStage?: string | null;
  readonly revertsFiles?: boolean;
  readonly onboarding?: MessageEditOnboardingState | null;
  readonly isDesktopClient?: boolean;
  readonly supportsAgyOnboardingTerminal?: boolean;
  readonly localRevealCommand?: boolean;
}

export interface MessageEditEvaluatedState<TInlineQuote extends MessageEditInlineQuoteLike = MessageEditInlineQuoteLike> {
  readonly locked: boolean;
  readonly inProgress: boolean;
  readonly unavailable: boolean;
  readonly unsupportedModelSettings: boolean;
  readonly activeInlineQuotes: readonly TInlineQuote[];
  readonly hasQuotes: boolean;
  readonly goalQuoteConflict: boolean;
  readonly hasPreservedAttachments: boolean;
  readonly onboardingView: MessageEditOnboardingView | null;
  readonly sendDisabled: boolean;
  readonly cancelDisabled: boolean;
  readonly inputReadOnly: boolean;
  readonly formAriaBusy: boolean;
  readonly sendAriaLabel: string;
  readonly statusText: string;
  readonly isErrorStatus: boolean;
  readonly showRevertHint: boolean;
}

export type MessageEditKeyAction = "ime-ignore" | "cancel" | "send" | "newline-manual" | "newline-blocked" | "newline-native" | "ignore" | "none";

// 按 6072e9be6 恢复（LP-0627）：旧位置 assets/harness/features/messages/message-edit.js:712-723
export function formatMessageEditProgressText(stage?: string | null): string {
  switch (stage) {
    case "rewinding":
      return "正在回退本轮，请勿重复发送。";
    case "reconnecting":
      return "正在重新连接，请勿重复发送。";
    case "sending":
      return "正在发送并确认送达，请勿重复发送。";
    default:
      return "正在确认送达，请勿重复发送。";
  }
}

// 按 6072e9be6 恢复（LP-0629）：旧位置 assets/harness/features/messages/message-edit.js:975
export function resolveMessageEditTextareaLabel(supportsHistoryEdit?: boolean): string {
  return supportsHistoryEdit === true ? "编辑历史消息" : "编辑最后一条消息";
}

// 用户要求（2026-12-09）：纯图片或纯音频/视频/PDF 附件消息（无文字正文）在历史行内编辑时同样允许直接重发；
// Claude 后端仅通过 retain_history_files 保留文件附件，Antigravity / Codex 可完整保留图片、文件及外部多模态媒体。（LP-0627 按 6072e9be6 恢复）
export function hasMessageEditPreservedAttachments(input: MessageEditPreservedAttachmentsInput): boolean {
  const originalText = typeof input.originalText === "string" ? input.originalText : "";
  const threadCwd = typeof input.threadCwd === "string" ? input.threadCwd : "";
  const quotedRefs = Array.isArray(input.quotedReferences) ? input.quotedReferences : [];

  const isQuoteOwnedMention = (part: { readonly type?: string; readonly path?: string } | null | undefined): boolean =>
    Boolean(
      part?.type === "mention" &&
        ((quotedRefs.length > 0 && isMentionOwnedByWorkspaceQuotes(part.path || "", quotedRefs, threadCwd)) ||
          isMentionOwnedByInlineFileMentions(part.path || "", originalText, threadCwd)),
    );

  const preservedContent = Array.isArray(input.content) ? input.content.filter(part => part && part.type !== "text" && !isQuoteOwnedMention(part)) : [];
  const rawFileAttachments = [
    ...(Array.isArray(input.fileAttachments) ? input.fileAttachments : []),
    ...(Array.isArray(input.attachments) ? input.attachments.filter(att => att && (att.kind === "file" || att.kind === "folder")) : []),
  ];
  const preservedFileAttachments = rawFileAttachments.filter(file => !isQuoteOwnedMention({ type: "mention", path: file?.path }));
  const preservedMediaAttachments = Array.isArray(input.attachments)
    ? input.attachments.filter(att => att && (att.kind === "image" || att.kind === "staged-image" || att.kind === "video"))
    : [];

  const isClaude = input.backend === "claude" || Boolean(input.threadId && claudeThreadId(input.threadId));
  if (isClaude) {
    return preservedFileAttachments.length > 0;
  }
  return (
    preservedContent.length > 0 ||
    preservedFileAttachments.length > 0 ||
    preservedMediaAttachments.length > 0 ||
    (Array.isArray(input.media) && input.media.length > 0) ||
    (Array.isArray(input.remoteImages) && input.remoteImages.length > 0) ||
    (Array.isArray(input.remoteVideos) && input.remoteVideos.length > 0)
  );
}

// 用户确认方案 1（2026-12-10）：当 Antigravity 末条消息编辑因实例未完成首次 CLI 引导而失败时，
// 独立折行渲染引导提示区（不挤压底部取消/发送按钮行，遵循 DESIGN.md 第 31.1 条）；
// Windows 本机桌面端提供「打开终端完成引导」直启纯 agy 终端（不锁当前会话）+ 备选「复制命令」，
// 远程 PC 网页、手机网页、PWA 与 Android 屏蔽本机终端入口，改为展示引导命令与「复制命令」。（LP-0627 按 6072e9be6 恢复）
export function resolveMessageEditOnboardingView(
  onboarding: MessageEditOnboardingState | null | undefined,
  options: {
    readonly isDesktopClient?: boolean;
    readonly supportsAgyOnboardingTerminal?: boolean;
    readonly locked?: boolean;
    readonly unavailable?: boolean;
    readonly localRevealCommand?: boolean;
  } = {},
): MessageEditOnboardingView | null {
  if (!onboarding) return null;
  const canLaunchTerminal = Boolean(options.isDesktopClient && options.supportsAgyOnboardingTerminal);
  const labelText = onboarding.instanceLabel ? `（${onboarding.instanceLabel}）` : "";
  const command = String(onboarding.command ?? "").trim();
  const hasCommand = Boolean(command);

  let text = "";
  if (canLaunchTerminal) {
    if (onboarding.launchError) {
      text = hasCommand
        ? `${onboarding.launchError}；也可复制下方命令在终端手动完成引导。`
        : `${onboarding.launchError}；请在对应终端手动运行一次 agy 完成首次引导后重试。`;
    } else if (onboarding.launched) {
      text = `已在终端启动 Antigravity CLI${labelText}，请完成首次引导并关闭终端后，再点击发送重试。`;
    } else {
      text = `当前 Antigravity 实例${labelText}尚未完成首次 CLI 引导，无法执行编辑。请先打开终端完成引导并关闭终端后重试。`;
    }
  } else {
    text = hasCommand
      ? `当前 Antigravity 实例${labelText}尚未完成首次 CLI 引导，无法执行编辑。请在宿主机终端运行以下命令完成引导并退出后重试：`
      : onboarding.message || `当前 Antigravity 实例${labelText}尚未完成首次 CLI 引导，请在宿主机终端运行一次 agy 完成引导并退出后重试。`;
  }

  const showCommand =
    hasCommand && (!canLaunchTerminal || Boolean(onboarding.launchError) || Boolean(onboarding.revealCommand) || Boolean(options.localRevealCommand));
  const showOpenButton = canLaunchTerminal;
  const showCopyButton = hasCommand;
  return {
    canLaunchTerminal,
    text,
    showCommand,
    command: showCommand ? command : "",
    showOpenButton,
    openDisabled: Boolean(onboarding.launching) || Boolean(options.locked) || Boolean(options.unavailable),
    openBusy: Boolean(onboarding.launching),
    openBusyLabel: "正在打开引导终端",
    showCopyButton,
    copyVariant: canLaunchTerminal ? "text" : "secondary",
    showActions: showOpenButton || showCopyButton,
  };
}

// 按 6072e9be6 恢复（LP-0627）：旧位置 assets/harness/features/messages/message-edit.js:749-968
export function evaluateMessageEditState<TInlineQuote extends MessageEditInlineQuoteLike = MessageEditInlineQuoteLike>(
  input: MessageEditStateInput<TInlineQuote>,
): MessageEditEvaluatedState<TInlineQuote> {
  const submitting = Boolean(input.submitting);
  const inProgress = submitting || Boolean(input.pending);
  const locked = Boolean(input.locked || inProgress);
  const unavailable = Boolean(input.unavailable);

  const chosenModel = typeof input.selectedModel === "string" ? input.selectedModel : "";
  const chosenEffort = typeof input.selectedEffort === "string" ? input.selectedEffort : "";
  const unsupportedModelSettings =
    Boolean((chosenModel && chosenModel !== input.threadModel) || (chosenEffort && chosenEffort !== input.threadReasoningEffort)) &&
    input.supportsMessageEditModelSettings !== true;

  const topQuotes = Array.isArray(input.quotes) ? input.quotes : [];
  const hasTopQuotes = topQuotes.length > 0;
  const normalizedInlineQuotes = Array.isArray(input.inlineQuotes) ? input.inlineQuotes.map(iq => ({ ...iq, placement: "inline" })) : [];
  const activeInlineQuotes = reconcileInlineQuotesForPlainEdit(input.text, input.originalText ?? "", normalizedInlineQuotes) as TInlineQuote[];
  const hasQuotes = hasTopQuotes || activeInlineQuotes.length > 0;
  // 用户要求（2026-12-08）：历史消息行内编辑同样拦截 `/goal` + 引用组合，禁用发送并在状态行给出明确提示；（LP-0627 按 6072e9be6 恢复）
  const goalQuoteConflict = hasQuotes && isGoalSlashPrompt(input.text);
  const hasPreservedAttachments = hasMessageEditPreservedAttachments(input);

  const activeOnboarding = !inProgress && input.onboarding ? input.onboarding : null;
  const onboardingView = resolveMessageEditOnboardingView(activeOnboarding, {
    isDesktopClient: input.isDesktopClient,
    supportsAgyOnboardingTerminal: input.supportsAgyOnboardingTerminal,
    locked,
    unavailable,
    localRevealCommand: input.localRevealCommand,
  });

  const sendDisabled =
    locked ||
    unavailable ||
    unsupportedModelSettings ||
    goalQuoteConflict ||
    Boolean(activeOnboarding?.launching) ||
    (!input.text.trim() && !hasQuotes && !hasPreservedAttachments);

  const externalError = typeof input.error === "string" ? input.error : "";
  const statusText = inProgress
    ? formatMessageEditProgressText(input.progressStage)
    : externalError ||
      (goalQuoteConflict
        ? "目标模式暂不支持附带引用，请先移除引用或取消目标前缀。"
        : unsupportedModelSettings
          ? "当前服务版本不支持编辑消息时切换模型或思考深度，请更新程序后再发送。"
          : unavailable
            ? "会话状态已变化，暂不能重新发送。可取消后重新编辑。"
            : "");

  const isErrorStatus = !inProgress && Boolean(statusText);
  // 用户要求（2026-12-02）：优先不回退工作区文件，但若对接引擎回退会连带回滚文件（如 Antigravity /rewind，
  // 服务端声明 messageEditRevertsFiles: true），须在编辑框按钮行左侧明确提示；存在状态/错误提示时让位于状态文本。（LP-0627 按 6072e9be6 恢复）
  const showRevertHint = input.revertsFiles === true && !statusText && !onboardingView;

  return {
    locked,
    inProgress,
    unavailable,
    unsupportedModelSettings,
    activeInlineQuotes,
    hasQuotes,
    goalQuoteConflict,
    hasPreservedAttachments,
    onboardingView,
    sendDisabled,
    cancelDisabled: locked,
    inputReadOnly: locked || unavailable,
    formAriaBusy: locked,
    sendAriaLabel: submitting ? "正在提交修改后的消息" : "发送修改后的消息",
    statusText,
    isErrorStatus,
    showRevertHint,
  };
}

export type SendShortcutResolverFn = (
  event: {
    readonly key?: string;
    readonly keyCode?: number;
    readonly isComposing?: boolean;
    readonly shiftKey?: boolean;
    readonly ctrlKey?: boolean;
    readonly metaKey?: boolean;
    readonly altKey?: boolean;
  },
  options: {
    readonly mode: "enter" | "ctrl_enter";
    readonly isComposing: boolean;
    readonly allowShiftEnterNewline: boolean;
    readonly allowSteerShortcut?: boolean;
    readonly touchOnly: boolean;
    readonly isAppleTouch: boolean;
  },
) => "send" | "steer" | "newline" | "ignore" | "none";

// 用户拍板（OPT-010，2026-12-08）：历史消息行内编辑框同步跟随发送快捷键设置，
// 避免切换为 Enter 发送后按 Ctrl + Enter 换行却误触发历史提交/文件回退；Enter 模式下同步保留 Shift + Enter 兼容换行。（LP-0629 按 6072e9be6 恢复）
export function resolveMessageEditKeyAction(
  event: {
    readonly key?: string;
    readonly keyCode?: number;
    readonly isComposing?: boolean;
    readonly shiftKey?: boolean;
    readonly ctrlKey?: boolean;
    readonly metaKey?: boolean;
    readonly altKey?: boolean;
  },
  options: {
    readonly sendShortcut?: string;
    readonly locked?: boolean;
    readonly isAndroidContainer?: boolean;
    readonly touchOnly?: boolean;
    readonly isAppleTouch?: boolean;
    readonly inputReadOnly?: boolean;
    readonly inputDisabled?: boolean;
    readonly resolveSendShortcut: SendShortcutResolverFn;
  },
): MessageEditKeyAction {
  if (event.isComposing || event.keyCode === 229) return "ime-ignore";
  if (event.key === "Escape") {
    return options.locked ? "none" : "cancel";
  }
  const shortcutMode: "enter" | "ctrl_enter" = options.sendShortcut === "enter" ? "enter" : "ctrl_enter";
  const enterAction = options.resolveSendShortcut(event, {
    mode: shortcutMode,
    isComposing: false,
    allowShiftEnterNewline: true,
    // 历史消息行内编辑属于回退重发而非运行中引导，显式禁用 Ctrl/⌘ + Shift + Enter 引导快捷键。
    allowSteerShortcut: false,
    touchOnly: Boolean(options.isAndroidContainer || options.touchOnly),
    isAppleTouch: Boolean(options.isAppleTouch),
  });
  if (enterAction === "send") return "send";
  if (enterAction === "newline") {
    if (event.ctrlKey || event.metaKey) {
      return options.inputReadOnly || options.inputDisabled ? "newline-blocked" : "newline-manual";
    }
    return "newline-native";
  }
  if (enterAction === "ignore") return "ignore";
  return "none";
}

export let editingMessage: any = null;
export function setEditingMessage(value?: any): any {
  editingMessage = value;
  // 按 6072e9be6 恢复（LP-0012）：旧位置 assets/harness/features/messages/message-edit.js:58-67；
  // 退出历史行内编辑（包括跨端回退、Claude 原位确认与放弃等待等非 cancelMessageEdit 路径）时，
  // React 架构下行内编辑顶部引用预览 Popover 由 MessageEditInline 复用的 ComposerQuotesStrip 独立 PopoverRoot 托管，
  // 随组件卸载或引用清空精准关闭所属预览 Popover，绝不误关同面板主编辑框预览。
  return editingMessage;
}
let transcriptPersistCanceler: any = null;
export function registerTranscriptPersistCanceler(fn?: any): any {
  transcriptPersistCanceler = typeof fn === "function" ? fn : null;
}
export function cancelPendingTranscriptPersist(_id?: any): any {
  transcriptPersistCanceler?.(_id);
}
let messageEditRecoveryHandler: any = null;
export function registerMessageEditRecovery(fn?: any): any {
  messageEditRecoveryHandler = typeof fn === "function" ? fn : null;
}
// 当其他端启动新轮次、触发上下文压缩或历史裁剪导致当前空闲（非提交在途）行内编辑目标失效时，
// 自动退出编辑态并将未提交的修改文字与引用保存到失败恢复横幅，避免取消按钮消失或输入区被永久锁死。
export function abortIdleMessageEdit(threadId?: any, { reason = "", preserveDraft = true, reschedule = true }: any = {}): any {
  if (!editingMessage || editingMessage.threadId !== threadId) return false;
  if (typeof isLocalMessageEditInFlight === "function" && isLocalMessageEditInFlight(threadId)) return false;
  if (editingMessage.submitting) return false;
  const editQuotes: any = Array.isArray(editingMessage.quotes) ? editingMessage.quotes : [];
  const origQuotes: any = Array.isArray(editingMessage.originalQuotes) ? editingMessage.originalQuotes : [];
  const editQuotesChanged: any = JSON.stringify(editQuotes) !== JSON.stringify(origQuotes);
  const hasUnsaved: any = (editingMessage.text !== editingMessage.originalText || editQuotesChanged) && (editingMessage.text.trim() || editQuotes.length > 0);
  const unsavedText: any = editingMessage.text;
  const unsavedQuotes: any = editQuotes.map((entry: any) => ({ ...entry }));
  setEditingMessage(null);
  if (preserveDraft && hasUnsaved && typeof messageEditRecoveryHandler === "function") {
    void messageEditRecoveryHandler({
      id: `aborted-edit-${randomId()}`,
      action: "editMessage",
      deviceId: session?.device?.id,
      payload: {
        threadId,
        prompt: unsavedText,
        ...(unsavedQuotes.length ? { quotes: unsavedQuotes } : {}),
      },
      draft: { text: unsavedText, skills: [], attachments: [], quotes: unsavedQuotes, goalMode: null },
    }).catch(() => {});
  }
  updateComposer();
  if (reschedule) scheduleMessages();
  if (reason) {
    notice(hasUnsaved ? `${reason}，你未提交的编辑内容已保留。` : `${reason}，已退出历史消息编辑。`, hasUnsaved);
  }
  return true;
}

// 幂等去重表：记录已完成原位接替的 (scope, threadId, clientUserMessageId)，
// 防止 item/updated、claude/history/updated、readHistoryPage、submitMessageEdit 与 resolvePending 多路径重复裁剪或闪屏。
const appliedMessageEdits = new Map<string, number>();
// 本地编辑回退回声追踪：按 (scope, threadId) 记下已提交编辑是否已见过 remote/threadReverted；
// Claude 热会话（emit_snapshot: false）及跨连接乱序下 HTTP 200 可能先于 SSE remote/threadReverted 到达，
// 凭一次性短 TTL 回声凭证吸收本次编辑自己的回退事件，避免误删已确认新气泡或触发 selectThread 清屏，
// 同时绝不影响其他端随后发起的真实回退。
const LOCAL_EDIT_REVERT_ECHO_TTL_MS = 15000;
const pendingLocalEditReverts = new Map<any, any>();

function localEditRevertKey(threadId?: any): any {
  if (!threadId) return "";
  const scope: any = privateInputScope(session) || "";
  return JSON.stringify([scope, threadId]);
}
function trimLocalEditReverts(): any {
  while (pendingLocalEditReverts.size > 32) {
    const oldest: any = pendingLocalEditReverts.keys().next().value;
    if (oldest === undefined) break;
    pendingLocalEditReverts.delete(oldest);
  }
}
export function noteLocalMessageEditStarted(threadId?: any, clientUserMessageId?: any): any {
  const key: any = localEditRevertKey(threadId);
  if (!key) return;
  pendingLocalEditReverts.delete(key);
  pendingLocalEditReverts.set(key, {
    clientUserMessageId: typeof clientUserMessageId === "string" && clientUserMessageId ? clientUserMessageId : null,
    revertSeen: false,
    completedAt: 0,
  });
  trimLocalEditReverts();
}
export function noteLocalEditReverted(threadId?: any, clientUserMessageId: any = null): any {
  const key: any = localEditRevertKey(threadId);
  if (!key) return;
  const normalizedCid: any = typeof clientUserMessageId === "string" && clientUserMessageId ? clientUserMessageId : null;
  const entry: any = pendingLocalEditReverts.get(key);
  if (entry) {
    entry.revertSeen = true;
    if (!entry.clientUserMessageId && normalizedCid) entry.clientUserMessageId = normalizedCid;
  } else {
    pendingLocalEditReverts.set(key, {
      clientUserMessageId: normalizedCid,
      revertSeen: true,
      completedAt: 0,
    });
    trimLocalEditReverts();
  }
}
export function noteLocalMessageEditFailed(threadId?: any, clientUserMessageId?: any): any {
  const key: any = localEditRevertKey(threadId);
  if (!key) return false;
  const entry: any = pendingLocalEditReverts.get(key);
  if (!entry) return false;
  if (!clientUserMessageId || !entry.clientUserMessageId || entry.clientUserMessageId === clientUserMessageId) {
    const wasReverted = entry.revertSeen === true;
    pendingLocalEditReverts.delete(key);
    return wasReverted;
  }
  return false;
}
export function clearCompletedLocalEditReverts(threadId: any = null): any {
  const targetKey: any = threadId ? localEditRevertKey(threadId) : "";
  for (const [key, entry] of [...pendingLocalEditReverts.entries()]) {
    if (targetKey && key !== targetKey) continue;
    if (entry.completedAt > 0) pendingLocalEditReverts.delete(key);
  }
}
export function settleLocalEditRevertAfterApply(threadId?: any, clientUserMessageId?: any): any {
  const key: any = localEditRevertKey(threadId);
  if (!key) return;
  const entry: any = pendingLocalEditReverts.get(key);
  if (!entry) {
    // 页面刷新后经 resolvePending 确认的编辑（未在本页走 noteLocalMessageEditStarted 且未在途见过回退）：
    // 补建一次性短 TTL 回声凭证，使紧随其后晚到的本次 remote/threadReverted 同样不会清屏或误删新气泡。
    if (typeof clientUserMessageId === "string" && clientUserMessageId) {
      pendingLocalEditReverts.set(key, {
        clientUserMessageId,
        revertSeen: false,
        completedAt: Date.now(),
      });
      trimLocalEditReverts();
    }
    return;
  }
  if (clientUserMessageId && entry.clientUserMessageId && entry.clientUserMessageId !== clientUserMessageId) return;
  if (entry.revertSeen) {
    pendingLocalEditReverts.delete(key);
  } else if (!entry.completedAt) {
    entry.completedAt = Date.now();
  }
}
export function consumeLocalEditRevertEcho(threadId?: any, { inFlight = false, clientUserMessageId = null }: any = {}): any {
  const key: any = localEditRevertKey(threadId);
  if (!key) return null;
  const entry: any = pendingLocalEditReverts.get(key);
  if (!entry) {
    // 页面刷新后恢复的在途 editMessage 回执若已收到一次 remote/threadReverted，
    // 补记 revertSeen=true，避免确认完成时再生成多余的回声凭证误吞后续外部回退。
    if (inFlight) {
      const normalizedCid: any = typeof clientUserMessageId === "string" && clientUserMessageId ? clientUserMessageId : null;
      pendingLocalEditReverts.set(key, {
        clientUserMessageId: normalizedCid,
        revertSeen: true,
        completedAt: 0,
      });
      trimLocalEditReverts();
      return { matched: true, inFlight: true, clientUserMessageId: normalizedCid };
    }
    return null;
  }
  if (entry.completedAt && Date.now() - entry.completedAt > LOCAL_EDIT_REVERT_ECHO_TTL_MS) {
    pendingLocalEditReverts.delete(key);
    return null;
  }
  if (inFlight) {
    entry.revertSeen = true;
    if (!entry.clientUserMessageId && typeof clientUserMessageId === "string" && clientUserMessageId) {
      entry.clientUserMessageId = clientUserMessageId;
    }
    return { matched: true, inFlight: true, clientUserMessageId: entry.clientUserMessageId };
  }
  if (entry.completedAt > 0 && !entry.revertSeen) {
    pendingLocalEditReverts.delete(key);
    return { matched: true, inFlight: false, clientUserMessageId: entry.clientUserMessageId };
  }
  return null;
}

function appliedMessageEditKey(threadId?: any, clientUserMessageId?: any): any {
  if (!threadId || typeof clientUserMessageId !== "string" || !clientUserMessageId) return "";
  const scope: any = privateInputScope(session) || "";
  return JSON.stringify([scope, threadId, clientUserMessageId]);
}
export function markMessageEditApplied(threadId?: any, clientUserMessageId?: any): any {
  const key: any = appliedMessageEditKey(threadId, clientUserMessageId);
  if (!key) return;
  appliedMessageEdits.delete(key);
  appliedMessageEdits.set(key, sharedEditCutRevision);
  while (appliedMessageEdits.size > 64) {
    const oldest: any = appliedMessageEdits.keys().next().value;
    if (oldest === undefined) break;
    appliedMessageEdits.delete(oldest);
  }
}
export function isMessageEditApplied(threadId?: any, clientUserMessageId?: any): any {
  const key: any = appliedMessageEditKey(threadId, clientUserMessageId);
  return key ? appliedMessageEdits.has(key) : false;
}
export function isLocalMessageEditInFlight(threadId: any = readMainSessionState().selectedId, activeReceipt: any = null): any {
  if (!threadId) return false;
  const receipt: any = activeReceipt || receiptForPayload({ threadId }) || pending;
  if (receipt?.action === "editMessage" && receipt.payload?.threadId === threadId) return true;
  return Boolean(editingMessage?.threadId === threadId && (editingMessage.submitting || getBusy()));
}

// 编辑回退裁剪轮次单源注册表：跨 conversationController（HTTP 历史读取）与 eventsBridge（SSE 增量帧）共享，
// 杜绝编辑 HTTP 200 返回后晚到的旧分支快照（如大体积 WSL 会话尚未完成 ingest_shared_snapshot 时的旧历史读或旧 SSE）使已裁剪轮次复活。
let sharedEditCutRevision = 0;
const evictedEditTurnsByThread = new Map<string, Map<string, number>>();

function trimEvictedEditTurns(): void {
  while (evictedEditTurnsByThread.size > 32) {
    const oldest = evictedEditTurnsByThread.keys().next().value;
    if (oldest === undefined) break;
    evictedEditTurnsByThread.delete(oldest);
  }
}

function appliedClientIdsForThreadSince(threadId: string, minRevision: number): string[] {
  const scope: string = privateInputScope(session) || "";
  const out: string[] = [];
  for (const [rawKey, rev] of appliedMessageEdits.entries()) {
    if (rev < minRevision) continue;
    try {
      const parsed = JSON.parse(String(rawKey));
      if (Array.isArray(parsed) && parsed[0] === scope && parsed[1] === threadId && typeof parsed[2] === "string" && parsed[2]) {
        out.push(parsed[2]);
      }
    } catch {}
  }
  return out;
}

export function getEditCutRevision(): number {
  return sharedEditCutRevision;
}

export function getEvictedEditTurnsMap(threadId?: string | null): ReadonlyMap<string, number> | undefined {
  const key = localEditRevertKey(threadId);
  return key ? evictedEditTurnsByThread.get(key) : undefined;
}

export function recordEvictedEditTurns(
  threadId: string | null | undefined,
  turnsOrIds: ReadonlyArray<string | { readonly id?: string | null; readonly _nativeUserId?: unknown } | null | undefined>,
  replacementTurnId: string | null = null,
): number {
  const key = localEditRevertKey(threadId);
  if (!key || !Array.isArray(turnsOrIds) || turnsOrIds.length === 0) return sharedEditCutRevision;
  const idsToEvict = new Set<string>();
  const replacement = typeof replacementTurnId === "string" && replacementTurnId.trim() ? replacementTurnId.trim() : null;
  for (const entry of turnsOrIds) {
    if (!entry) continue;
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed && trimmed !== replacement && !trimmed.startsWith("remote-confirmed-turn:")) idsToEvict.add(trimmed);
      continue;
    }
    const tid = typeof entry.id === "string" ? entry.id.trim() : "";
    if (tid && tid !== replacement && !tid.startsWith("remote-confirmed-turn:")) idsToEvict.add(tid);
    const nativeUid = typeof entry._nativeUserId === "string" ? entry._nativeUserId.trim() : "";
    if (nativeUid && nativeUid !== replacement) idsToEvict.add(nativeUid);
  }
  if (idsToEvict.size === 0) {
    if (replacement) clearWaveWatermarksForThread(threadId, [replacement]);
    return sharedEditCutRevision;
  }
  clearWaveWatermarksForThread(threadId, replacement ? [...idsToEvict, replacement] : idsToEvict);
  sharedEditCutRevision += 1;
  let threadMap = evictedEditTurnsByThread.get(key);
  if (!threadMap) {
    threadMap = new Map<string, number>();
    evictedEditTurnsByThread.set(key, threadMap);
    trimEvictedEditTurns();
  }
  if (replacement) threadMap.delete(replacement);
  for (const id of idsToEvict) {
    threadMap.delete(id);
    threadMap.set(id, sharedEditCutRevision);
  }
  while (threadMap.size > 128) {
    const oldest = threadMap.keys().next().value;
    if (oldest === undefined) break;
    threadMap.delete(oldest);
  }
  return sharedEditCutRevision;
}

export function unmarkEvictedEditTurn(threadId: string | null | undefined, turnId: string | null | undefined): void {
  const key = localEditRevertKey(threadId);
  const tid = typeof turnId === "string" ? turnId.trim() : "";
  if (!key || !tid) return;
  evictedEditTurnsByThread.get(key)?.delete(tid);
}

export function clearEvictedEditTurns(threadId: string | null | undefined = null): void {
  if (!threadId) {
    evictedEditTurnsByThread.clear();
    clearAllWaveWatermarks();
    return;
  }
  const key = localEditRevertKey(threadId);
  if (key) {
    evictedEditTurnsByThread.delete(key);
    clearWaveWatermarksForThread(threadId);
  }
}

export function isTurnIdEvictedByEdit(threadId: string | null | undefined, turnId: string | null | undefined): boolean {
  const key = localEditRevertKey(threadId);
  const tid = typeof turnId === "string" ? turnId.trim() : "";
  if (!key || !tid) return false;
  return evictedEditTurnsByThread.get(key)?.has(tid) === true;
}

export function isTurnEvictedByEdit(
  threadId: string | null | undefined,
  turn: { readonly id?: string | null; readonly _nativeUserId?: unknown; readonly items?: readonly unknown[] } | null | undefined,
): boolean {
  if (!threadId || !turn) return false;
  const key = localEditRevertKey(threadId);
  const threadMap = key ? evictedEditTurnsByThread.get(key) : undefined;
  if (!threadMap || threadMap.size === 0) return false;
  const tid = typeof turn.id === "string" ? turn.id.trim() : "";
  const nativeUid = typeof turn._nativeUserId === "string" ? turn._nativeUserId.trim() : "";
  const tidRev = tid ? threadMap.get(tid) : undefined;
  const nativeRev = nativeUid ? threadMap.get(nativeUid) : undefined;
  if (tidRev === undefined && nativeRev === undefined) return false;
  const maxEvictedRev = Math.max(tidRev ?? 0, nativeRev ?? 0);
  // 仅当轮次携带不早于本次裁剪代次（appliedRev >= maxEvictedRev）的新编辑 clientUserMessageId 时才解除同 turnId 复用标记，
  // 严防连续二次编辑同一轮（v1 -> v2）时，上一版已淘汰的 v1 快照命中历史 appliedMessageEdits 误复活。
  const items = Array.isArray(turn.items) ? turn.items : [];
  if (items.length > 0) {
    const appliedCids = appliedClientIdsForThreadSince(threadId, maxEvictedRev);
    if (appliedCids.some(cid => Boolean(acceptedSendItem(items, cid)))) {
      if (tid) threadMap.delete(tid);
      if (nativeUid) threadMap.delete(nativeUid);
      return false;
    }
  }
  return true;
}

export function collectEvictedBranchIdentities(
  evictedTurns: ReadonlyArray<{ readonly id?: string | null; readonly _nativeUserId?: unknown; readonly items?: readonly any[] } | null | undefined>,
  extraIds: ReadonlyArray<string | null | undefined> = [],
): { readonly turnIds: string[]; readonly messageIdentities: string[] } {
  const turnIdSet = new Set<string>();
  const msgIdSet = new Set<string>();
  for (const extra of extraIds) {
    if (typeof extra === "string" && extra.trim()) msgIdSet.add(extra.trim());
  }
  for (const turn of evictedTurns) {
    if (!turn) continue;
    const tid = typeof turn.id === "string" ? turn.id.trim() : "";
    if (tid) {
      turnIdSet.add(tid);
      msgIdSet.add(tid);
    }
    const nativeUid = typeof turn._nativeUserId === "string" ? turn._nativeUserId.trim() : "";
    if (nativeUid) {
      turnIdSet.add(nativeUid);
      msgIdSet.add(nativeUid);
    }
    const items = Array.isArray(turn.items) ? turn.items : [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      for (const id of sentMessageIdentities(item)) {
        if (typeof id === "string" && id.trim()) msgIdSet.add(id.trim());
      }
      for (const candidate of [item.id, item.clientId, item.clientMessageId, item.clientUserMessageId, item.serverUserMessageId, item.nativeId]) {
        if (typeof candidate === "string" && candidate.trim()) msgIdSet.add(candidate.trim());
      }
    }
  }
  return { turnIds: [...turnIdSet], messageIdentities: [...msgIdSet] };
}

export function resetMessageEditProtocolState(): void {
  appliedMessageEdits.clear();
  pendingLocalEditReverts.clear();
  evictedEditTurnsByThread.clear();
}
