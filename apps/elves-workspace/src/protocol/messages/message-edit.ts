import { scheduleMessages, updateComposer } from "../core/actions";
import { randomId } from "../core/util";
import { readMainSessionState } from "../core/pane-registry";
import { getBusy, session } from "../core/state";
import { pending } from "../conversation/pending-state";
import { receiptForPayload } from "../conversation/receipt-registry";
import { privateInputScope } from "../session/capabilities";
import { notice } from "../ui/host-hooks";

let closeQuotePreviewPopoverHook: any = () => {};
export function registerMessageEditUiHooks(hooks: any = {}): void {
  if (typeof hooks.closeQuotePreviewPopover === "function") closeQuotePreviewPopoverHook = hooks.closeQuotePreviewPopover;
}

export let editingMessage: any = null;
export function setEditingMessage(value?: any): any {
  const previous: any = editingMessage;
  editingMessage = value;
  // 退出历史行内编辑（包括跨端回退、Claude 原位确认与放弃等待等非 cancelMessageEdit 路径）时，
  // 仅精准关闭归属于当前行内编辑器容器的引用预览 Popover，避免误关同面板主编辑框预览。
  if (previous && !value && previous.quotesBar) {
    closeQuotePreviewPopoverHook({ immediate: true, container: previous.quotesBar });
  }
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
const appliedMessageEdits = new Set<any>();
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
  appliedMessageEdits.add(key);
  while (appliedMessageEdits.size > 32) {
    const oldest: any = appliedMessageEdits.values().next().value;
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
