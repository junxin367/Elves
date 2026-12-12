// 已发送消息的编辑：进入/取消编辑、编辑器与提交。

import { isAndroidContainer } from "../../platform.js";
import { createButton, setButtonLoading } from "../../ui/button.js";
import { copyText } from "../../ui/clipboard.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { api } from "../api.js";
import {
  closeComposerMenus, loadSidebar, mutate, reloadThread, renderMessages, scheduleMessages, selectThread,
  updateComposer
} from "../../core/actions.js";
import * as actionGuards from "../../core/action-guards.js";
import {
  getMainConversationPane, getMainPaneComposer, getMainPaneRef,
  readMainComposerState, readMainSessionState
} from "../../core/pane-registry.js";
import { getBusy, getConnected, session, getStopping } from "../../core/state.js";
import { readCache, transcriptCache } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { rememberDraft } from "../composer/drafts.js";
import {
  isAppleTouchShortcutPlatform, isTouchOnlyShortcutEnvironment, normalizeSendShortcut, resolveSendShortcutAction
} from "../composer/composer-rules.js";
import { isMentionOwnedByInlineFileMentions } from "../composer/file-mentions.js";
import { currentModelId } from "../composer/model-choice.js";
import { focusPromptEditor, promptPlainText, resizeEditorInput, writePromptContent } from "../composer/prompt-editor.js";
import { sharedSettingsState } from "../settings/shared-state.js";
import { compactionLocked } from "../conversation/compaction.js";
import {
  clearThreadInlineError, currentClaudeHistoryOrder, setRecentHistoryPage
} from "../conversation/history-state.js";
import { removeLiveThreadStore } from "../conversation/live-store.js";
import { acceptedSendItem, pending, reportMutationError } from "../conversation/pending-state.js";
import { beginReceiptActivity, captureReceiptOwner, receiptActivityForThread } from "../conversation/receipt-context.js";
import { receiptForPayload } from "../conversation/receipt-registry.js";
import { enrichTurnTranscriptEvents } from "../conversation/transcript-events.js";
import {
  extractEditableQuotesFromItem, isGoalSlashPrompt, isMentionOwnedByWorkspaceQuotes,
  reconcileInlineQuotesForPlainEdit, serializeQuotesPayload, splitQuotesByPlacement
} from "../quotes/model.js";
import { closeQuotePreviewPopover, renderComposerQuotesBar } from "../quotes/render.js";
import { messageCopyText, messageEditText, textContent } from "./user-content.js";
import { clearSentMessageDisplays, confirmSendDisplay } from "../queue/sent-display.js";
import { editingQueuedMessage, getPaneEditingQueuedMessage, queuedActionBusy, syncEditableMessageMetadata } from "../queue/state.js";
import { antigravityUnsupportedGoalControl } from "../goal/state.js";
import { threadSentMessageEditAllowed } from "../session/action-capabilities.js";
import {
  antigravityThreadId, claudeThreadId, isActiveThread, privateInputScope, threadReadOnly
} from "../session/capabilities.js";
import { readScope } from "../session/thread-cache.js";

export let editingMessage = null;
export function setEditingMessage(value) {
  const previous = editingMessage;
  editingMessage = value;
  // 退出历史行内编辑（包括跨端回退、Claude 原位确认与放弃等待等非 cancelMessageEdit 路径）时，
  // 仅精准关闭归属于当前行内编辑器容器的引用预览 Popover，避免误关同面板主编辑框预览。
  if (previous && !value && previous.quotesBar && typeof closeQuotePreviewPopover === "function") {
    closeQuotePreviewPopover({ immediate: true, container: previous.quotesBar });
  }
  return editingMessage;
}
let transcriptPersistCanceler = null;
export function registerTranscriptPersistCanceler(fn) {
  transcriptPersistCanceler = typeof fn === "function" ? fn : null;
}
let messageEditRecoveryHandler = null;
export function registerMessageEditRecovery(fn) {
  messageEditRecoveryHandler = typeof fn === "function" ? fn : null;
}
// 当其他端启动新轮次、触发上下文压缩或历史裁剪导致当前空闲（非提交在途）行内编辑目标失效时，
// 自动退出编辑态并将未提交的修改文字与引用保存到失败恢复横幅，避免取消按钮消失或输入区被永久锁死。
export function abortIdleMessageEdit(threadId, { reason = "", preserveDraft = true, reschedule = true } = {}) {
  if (!editingMessage || editingMessage.threadId !== threadId) return false;
  if (typeof isLocalMessageEditInFlight === "function" && isLocalMessageEditInFlight(threadId)) return false;
  if (editingMessage.submitting) return false;
  const editQuotes = Array.isArray(editingMessage.quotes) ? editingMessage.quotes : [];
  const origQuotes = Array.isArray(editingMessage.originalQuotes) ? editingMessage.originalQuotes : [];
  const editQuotesChanged = JSON.stringify(editQuotes) !== JSON.stringify(origQuotes);
  const hasUnsaved = (editingMessage.text !== editingMessage.originalText || editQuotesChanged)
    && (editingMessage.text.trim() || editQuotes.length > 0);
  const unsavedText = editingMessage.text;
  const unsavedQuotes = editQuotes.map(entry => ({ ...entry }));
  setEditingMessage(null);
  if (preserveDraft && hasUnsaved && typeof messageEditRecoveryHandler === "function") {
    void messageEditRecoveryHandler({
      id: `aborted-edit-${randomId()}`,
      action: "editMessage",
      deviceId: session?.device?.id,
      payload: {
        threadId,
        prompt: unsavedText,
        ...(unsavedQuotes.length ? { quotes: unsavedQuotes } : {})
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
const appliedMessageEdits = new Set();
// 本地编辑回退回声追踪：按 (scope, threadId) 记下已提交编辑是否已见过 remote/threadReverted；
// Claude 热会话（emit_snapshot: false）及跨连接乱序下 HTTP 200 可能先于 SSE remote/threadReverted 到达，
// 凭一次性短 TTL 回声凭证吸收本次编辑自己的回退事件，避免误删已确认新气泡或触发 selectThread 清屏，
// 同时绝不影响其他端随后发起的真实回退。
const LOCAL_EDIT_REVERT_ECHO_TTL_MS = 15000;
const pendingLocalEditReverts = new Map();
function localEditRevertKey(threadId) {
  if (!threadId) return "";
  const scope = typeof privateInputScope === "function" ? privateInputScope(session) || "" : "";
  return JSON.stringify([scope, threadId]);
}
function trimLocalEditReverts() {
  while (pendingLocalEditReverts.size > 32) {
    const oldest = pendingLocalEditReverts.keys().next().value;
    if (oldest === undefined) break;
    pendingLocalEditReverts.delete(oldest);
  }
}
export function noteLocalMessageEditStarted(threadId, clientUserMessageId) {
  const key = localEditRevertKey(threadId);
  if (!key) return;
  pendingLocalEditReverts.delete(key);
  pendingLocalEditReverts.set(key, {
    clientUserMessageId: typeof clientUserMessageId === "string" && clientUserMessageId ? clientUserMessageId : null,
    revertSeen: false,
    completedAt: 0,
  });
  trimLocalEditReverts();
}
export function noteLocalEditReverted(threadId, clientUserMessageId = null) {
  const key = localEditRevertKey(threadId);
  if (!key) return;
  const normalizedCid = typeof clientUserMessageId === "string" && clientUserMessageId ? clientUserMessageId : null;
  const entry = pendingLocalEditReverts.get(key);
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
export function noteLocalMessageEditFailed(threadId, clientUserMessageId) {
  const key = localEditRevertKey(threadId);
  if (!key) return false;
  const entry = pendingLocalEditReverts.get(key);
  if (!entry) return false;
  if (!clientUserMessageId || !entry.clientUserMessageId || entry.clientUserMessageId === clientUserMessageId) {
    const wasReverted = entry.revertSeen === true;
    pendingLocalEditReverts.delete(key);
    return wasReverted;
  }
  return false;
}
export function clearCompletedLocalEditReverts(threadId = null) {
  const targetKey = threadId ? localEditRevertKey(threadId) : "";
  for (const [key, entry] of [...pendingLocalEditReverts.entries()]) {
    if (targetKey && key !== targetKey) continue;
    if (entry.completedAt > 0) pendingLocalEditReverts.delete(key);
  }
}
export function settleLocalEditRevertAfterApply(threadId, clientUserMessageId) {
  const key = localEditRevertKey(threadId);
  if (!key) return;
  const entry = pendingLocalEditReverts.get(key);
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
export function consumeLocalEditRevertEcho(threadId, { inFlight = false, clientUserMessageId = null } = {}) {
  const key = localEditRevertKey(threadId);
  if (!key) return null;
  const entry = pendingLocalEditReverts.get(key);
  if (!entry) {
    // 页面刷新后恢复的在途 editMessage 回执若已收到一次 remote/threadReverted，
    // 补记 revertSeen=true，避免确认完成时再生成多余的回声凭证误吞后续外部回退。
    if (inFlight) {
      const normalizedCid = typeof clientUserMessageId === "string" && clientUserMessageId ? clientUserMessageId : null;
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

function appliedMessageEditKey(threadId, clientUserMessageId) {
  if (!threadId || typeof clientUserMessageId !== "string" || !clientUserMessageId) return "";
  const scope = typeof privateInputScope === "function" ? privateInputScope(session) || "" : "";
  return JSON.stringify([scope, threadId, clientUserMessageId]);
}
export function markMessageEditApplied(threadId, clientUserMessageId) {
  const key = appliedMessageEditKey(threadId, clientUserMessageId);
  if (!key) return;
  appliedMessageEdits.delete(key);
  appliedMessageEdits.add(key);
  while (appliedMessageEdits.size > 32) {
    const oldest = appliedMessageEdits.values().next().value;
    if (oldest === undefined) break;
    appliedMessageEdits.delete(oldest);
  }
}
export function isMessageEditApplied(threadId, clientUserMessageId) {
  const key = appliedMessageEditKey(threadId, clientUserMessageId);
  return key ? appliedMessageEdits.has(key) : false;
}
export function isLocalMessageEditInFlight(threadId = readMainSessionState().selectedId, activeReceipt = null) {
  if (!threadId) return false;
  const receipt = activeReceipt
    || (typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    || pending;
  if (receipt?.action === "editMessage" && receipt.payload?.threadId === threadId) return true;
  return Boolean(editingMessage?.threadId === threadId && (editingMessage.submitting || getBusy()));
}
function clearTurnAuxState(id) {
  const paneState = typeof getMainConversationPane === "function" ? getMainConversationPane()?.state : null;
  if (!paneState) return;
  const { partialItems, turnFieldVersions, transcriptEvents } = paneState;
  for (const key of [...partialItems]) if (key.startsWith(`${id}:`)) partialItems.delete(key);
  for (const key of [...turnFieldVersions.keys()]) if (key.startsWith(`${id}:`)) turnFieldVersions.delete(key);
  for (const [eventKey, event] of [...transcriptEvents.entries()]) {
    if (event?.turnId === id) transcriptEvents.delete(eventKey);
  }
}

// 供 readHistoryPage 命中已确认新轮次时在合并前做轻量原位预裁剪：
// 仅退出编辑态、清理旧分支与标记幂等，绝不为 confirmedTurn 伪造高版本骨架或推高 messageVersion/claudeHistoryOrder.version，
// 避免紧随其后的 mergeHistoryTurn / orderClaudeHistoryTurns 误将刚取回的服务端完整快照丢弃。
export function prepareHistoryPageEditHandoff({
  threadId, turnId = null, clientUserMessageId = null, authoritativeTurnIds = null,
  pageTurnIds = null, confirmedTurnId = null, confirmedTurnStatus = null
} = {}) {
  const mainState = readMainSessionState();
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (!threadId || mainState.selectedId !== threadId) return { handedOff: false };
  const edit = editingMessage?.threadId === threadId ? editingMessage : null;
  const editedTurnId = turnId || edit?.turnId || null;
  const effectiveClientId = clientUserMessageId || edit?.clientUserMessageId || null;
  if (!effectiveClientId) return { handedOff: false };
  if (isMessageEditApplied(threadId, effectiveClientId)) {
    if (editingMessage?.threadId === threadId) setEditingMessage(null);
    return { handedOff: true, alreadyApplied: true };
  }
  if (editingMessage?.threadId === threadId) setEditingMessage(null);
  clearSentMessageDisplays(threadId, { retire: true });
  setRecentHistoryPage(null);
  if (typeof clearThreadInlineError === "function") clearThreadInlineError(threadId);
  // 本页已命中 confirmedTurnId，说明 result.data 已经是回退重发后的权威最新页：
  // 同时将 authoritativeTurnIds 与 pageTurnIds 并入 keepIds，避免无 turnIds 后端（Codex）在 cutIndex < 0 时误删本页前序合法历史。
  const keepIds = new Set([
    ...(Array.isArray(authoritativeTurnIds) ? authoritativeTurnIds : []),
    ...(Array.isArray(pageTurnIds) ? pageTurnIds : []),
  ]);
  if (confirmedTurnId) keepIds.add(confirmedTurnId);
  const paneState = mainPane?.state;
  if (!paneState) return { handedOff: false };
  const { turns, turnVersions, thread } = paneState;
  const entries = [...turns.entries()];
  const cutIndex = editedTurnId ? entries.findIndex(([id]) => id === editedTurnId) : -1;
  // cutIndex >= 0 时保留原编辑位置之前全部轮次；若原编辑轮次已滑出当前视图窗口（cutIndex < 0），
  // 不存在可安全保留的前序锚点，需将当前窗口内不在权威 keepIds 的旧轮一并清理，防止 Codex/AGY 残留乱序幽灵旧轮。
  const toRemove = cutIndex >= 0
    ? entries.slice(cutIndex).map(([id]) => id).filter(id => !keepIds.has(id))
    : (editedTurnId ? entries.map(([id]) => id).filter(id => !keepIds.has(id)) : []);
  if (toRemove.length) {
    // 同步推进 messageVersion 保持全局 max(turnVersions) <= messageVersion 不变量；
    // 当轮 readHistoryPage 已在调用前采样 readVersion，且 confirmedTurnId 不在 toRemove 中，不影响当页权威合并。
    const pruneVersion = mainPane ? mainPane.bumpMessageVersion() : (mainState.messageVersion + 1);
    for (const rid of toRemove) {
      turns.delete(rid);
      clearTurnAuxState(rid);
      turnVersions.set(rid, pruneVersion);
    }
    // 仅当响应未携带权威 turnIds（如 Codex）时同步剔除本地顺序表中的旧轮；
    // 有权威 turnIds 时保留版本号不高于 readVersion，交由同轮 orderClaudeHistoryTurns 直接采纳权威顺序。
    if (!Array.isArray(authoritativeTurnIds)) {
      const currentOrder = typeof currentClaudeHistoryOrder === "function" ? currentClaudeHistoryOrder() : null;
      if (Array.isArray(currentOrder)) {
        const removedSet = new Set(toRemove);
        mainPane?.setClaudeOrder?.(currentOrder.filter(id => !removedSet.has(id)), pruneVersion);
      }
    }
  }
  // 若后端复用与原轮次相同的 turnId，先清掉旧轮对象但不推高该 id 的 turnVersions，
  // 确保同轮 readHistoryPage 的过滤与 mergeHistoryTurn 按全新轮次完整采纳服务端快照。
  if (confirmedTurnId && confirmedTurnId === editedTurnId && turns.has(editedTurnId)) {
    const oldTurn = turns.get(editedTurnId);
    const hasOldOtherUser = (oldTurn?.items || []).some(item =>
      item?.type === "userMessage" && item.clientId !== effectiveClientId);
    if (!acceptedSendItem(oldTurn?.items || [], effectiveClientId) || hasOldOtherUser) {
      turns.delete(editedTurnId);
      clearTurnAuxState(editedTurnId);
    }
  }
  mainPane?.syncLiveStore?.({ broadcast: false });
  if (thread?.id === threadId) {
    const patch = {
      messageEditReady: false,
      editableMessage: null,
      ...(confirmedTurnStatus === "inProgress" ? {
        // 同步活跃态并清除旧失败标记（不推高 statusVersion，以免压过紧随返回的 /api/read/thread 权威终态）。
        status: { type: "active" },
        lastTurnOutcome: null,
        passiveActiveTurnId: null,
        passiveStartedAtMs: null
      } : {})
    };
    mainPane?.patchThread?.(patch, { threadId });
    if (typeof syncEditableMessageMetadata === "function") syncEditableMessageMetadata();
  }
  markMessageEditApplied(threadId, effectiveClientId);
  settleLocalEditRevertAfterApply(threadId, effectiveClientId);
  mainPane?.setFollowMessages?.(true);
  updateComposer();
  return { handedOff: true, alreadyApplied: false };
}

// 用户要求（2026-12-03）：Codex、Claude、Antigravity 三个实例编辑历史消息并确认送达后，
// 必须保持编辑位置之前的全部历史轮次原位可见且不触发整页清空/“正在加载最新消息…”，
// 同时在同一帧内原位移除原编辑框及其后续旧分支并展示已确认的新消息正文（无空白期、无新旧双渲染）。
// 同步核对点：submitMessageEdit（message-edit.js）、receive / receiveClaudeHistory（events.js）、
// resolvePending（pending.js）与 pruneCachedHistory / readHistoryPage（history.js）。
export function applyAcceptedMessageEdit({
  threadId, turnId = null, messageId = null, prompt = "", quotes = null, clientUserMessageId = null,
  originalAttachments = null, result = null
} = {}) {
  const edit = editingMessage?.threadId === threadId ? editingMessage : null;
  const editedTurnId = turnId || edit?.turnId || null;
  const editedMessageId = messageId || edit?.messageId || null;
  const effectivePrompt = typeof prompt === "string" && prompt.trim()
    ? prompt.trim() : (edit?.text?.trim() || "");
  const effectiveQuotes = Array.isArray(quotes) ? quotes : (Array.isArray(edit?.quotes) ? edit.quotes : []);
  const effectiveClientId = clientUserMessageId
    || edit?.clientUserMessageId
    || result?.clientUserMessageId
    || result?.messageId
    || null;
  const attachments = originalAttachments || edit?.preservedAttachments || null;

  if (!threadId) return { applied: false, rendered: false, needsFullSelect: false };
  const mainState = readMainSessionState();
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;

  // 已切离该会话：绝不改动当前前台会话状态，并取消延迟写盘、彻底清理目标会话旧缓存，防止切回闪出旧历史。
  if (mainState.selectedId !== threadId) {
    if (edit) setEditingMessage(null);
    clearSentMessageDisplays(threadId, { retire: true });
    transcriptPersistCanceler?.(threadId);
    if (typeof removeLiveThreadStore === "function" && session)
      removeLiveThreadStore(privateInputScope(session), threadId);
    if (session?.device?.id) transcriptCache?.remove?.(session.device.id, threadId);
    if (typeof readScope !== "undefined" && readScope && typeof readCache !== "undefined") {
      void readCache.remove(readScope, "transcript", threadId).catch(() => {});
      void readCache.remove(readScope, "thread", threadId).catch(() => {});
    }
    if (effectiveClientId) markMessageEditApplied(threadId, effectiveClientId);
    settleLocalEditRevertAfterApply(threadId, effectiveClientId);
    return { applied: false, rendered: false, needsFullSelect: false };
  }

  // 幂等保护：若本条编辑已被早到的原生事件（item/updated、claude/history/updated 或 readHistoryPage）原位接替，
  // 或已交由首个调用方执行全量重选，后续并发路径不再重复清空/裁剪或二次清屏，直接交由调用方静默 reloadThread。
  if (effectiveClientId && isMessageEditApplied(threadId, effectiveClientId)) {
    let rendered = false;
    if (editingMessage?.threadId === threadId) {
      setEditingMessage(null);
      updateComposer();
      renderMessages();
      rendered = true;
    }
    return { applied: true, rendered, needsFullSelect: false };
  }

  // 冷启动或尚未初始化历史时无法原地裁剪，登记幂等后退回原 selectThread 兜底路径（防并发二次清屏）。
  if (!mainState.historyInitialized) {
    if (editingMessage?.threadId === threadId) setEditingMessage(null);
    clearSentMessageDisplays(threadId, { retire: true });
    if (effectiveClientId) markMessageEditApplied(threadId, effectiveClientId);
    settleLocalEditRevertAfterApply(threadId, effectiveClientId);
    updateComposer();
    return { applied: false, rendered: false, needsFullSelect: true };
  }

  const paneState = mainPane?.state;
  if (!paneState) return { applied: false, rendered: false, needsFullSelect: true };
  const { turns, turnVersions, itemVersions, thread } = paneState;
  const resultTurnId = result?.turnId || result?.result?.turnId || null;
  const resultItem = result?.item?.type === "userMessage" ? result.item : null;
  const matchedNativeTurn = effectiveClientId
    ? [...turns.values()].find(candidate =>
        candidate && (candidate.id !== editedTurnId || candidate.id === resultTurnId)
        && acceptedSendItem(candidate.items || [], effectiveClientId))
    : null;
  const newTurnId = resultTurnId || matchedNativeTurn?.id || null;

  // 若既无真实原生新消息、又无可用于身份去重的 clientUserMessageId（极老服务端），安全退回全量重选，避免产生无法去重的副本。
  if (!resultItem && !matchedNativeTurn && !effectiveClientId) {
    if (editingMessage?.threadId === threadId) setEditingMessage(null);
    clearSentMessageDisplays(threadId, { retire: true });
    updateComposer();
    return { applied: false, rendered: false, needsFullSelect: true };
  }

  const entries = [...turns.entries()];
  const cutIndex = editedTurnId ? entries.findIndex(([id]) => id === editedTurnId) : -1;
  // 若原编辑轮次已不在当前已加载窗口（cutIndex < 0），不存在可安全原地保留的前序锚点；
  // 绝不把 newTurnId 尾插到未知旧轮之后污染 pruneCachedHistory，登记幂等后由首个调用方一次性全量重选。
  if (cutIndex < 0) {
    if (editingMessage?.threadId === threadId) setEditingMessage(null);
    clearSentMessageDisplays(threadId, { retire: true });
    if (effectiveClientId) markMessageEditApplied(threadId, effectiveClientId);
    settleLocalEditRevertAfterApply(threadId, effectiveClientId);
    updateComposer();
    return { applied: false, rendered: false, needsFullSelect: true };
  }

  const version = mainPane ? mainPane.bumpMessageVersion() : (mainState.messageVersion + 1);
  if (editingMessage?.threadId === threadId) setEditingMessage(null);
  clearSentMessageDisplays(threadId, { retire: true });
  setRecentHistoryPage(null);
  if (typeof clearThreadInlineError === "function") clearThreadInlineError(threadId);

  const now = Date.now();
  const preserved = entries.slice(0, cutIndex).filter(([id]) => id !== newTurnId);
  const removedIds = entries.slice(cutIndex).map(([id]) => id).filter(id => id !== newTurnId);

  for (const rid of removedIds) {
    clearTurnAuxState(rid);
    turnVersions.set(rid, version);
  }

  // 同步清理权威轮次顺序中的已回退旧轮次，并推进 claudeOrderVersion，防止迟到 HTTP 回包复活旧顺序。
  const currentOrder = typeof currentClaudeHistoryOrder === "function" ? currentClaudeHistoryOrder() : null;
  if (Array.isArray(currentOrder)) {
    const removedSet = new Set(removedIds);
    const nextOrder = currentOrder.filter(id => !removedSet.has(id));
    if (newTurnId && !nextOrder.includes(newTurnId)) nextOrder.push(newTurnId);
    mainPane?.setClaudeOrder?.(nextOrder, version);
  }

  let targetTurn = null;
  if (newTurnId) {
    const existingNew = turns.get(newTurnId) || null;
    const reusingEditedId = newTurnId === editedTurnId;
    const existingHasNewNative = Boolean(existingNew && effectiveClientId
      && acceptedSendItem(existingNew.items || [], effectiveClientId));
    // 若后端复用原 turnId 且实时事件已先把新 userMessage 追加到旧轮对象上，
    // 只要旧轮内仍残留原 editedMessageId 或其他旧 userMessage，就必须清空旧轮并以新轮重建，避免旧问旧答与旧终态残留。
    const existingHasOldEditedMessage = Boolean(
      reusingEditedId && existingNew && (
        (editedMessageId && (existingNew.items || []).some(item => item?.id === editedMessageId && item.id !== resultItem?.id))
        || (resultItem && (existingNew.items || []).some(item =>
          item?.type === "userMessage" && item.id !== resultItem.id && item.clientId !== effectiveClientId))
      )
    );
    const existingStillOld = Boolean(reusingEditedId && existingNew && (!existingHasNewNative || existingHasOldEditedMessage));
    if (existingStillOld) clearTurnAuxState(newTurnId);

    const baseItems = existingNew && !existingStillOld ? [...(existingNew.items || [])] : [];
    if (resultItem) {
      const idx = baseItems.findIndex(item => item.id === resultItem.id
        || (effectiveClientId && item.remotePendingInput && item.clientId === effectiveClientId));
      if (idx >= 0) baseItems[idx] = resultItem;
      else baseItems.unshift(resultItem);
    }
    targetTurn = enrichTurnTranscriptEvents(
      existingNew && !existingStillOld
        ? { ...existingNew, items: baseItems }
        : {
            id: newTurnId,
            status: result?.status || "inProgress",
            items: baseItems,
            startedAt: now,
            turnStartedAtMs: now,
          }
    );
    turnVersions.set(newTurnId, version);
    for (const item of targetTurn.items || []) {
      if (item?.id) itemVersions.set(`${newTurnId}:${item.id}`, version);
    }
    getMainConversationPane()?.setTurns?.(new Map([...preserved, [newTurnId, targetTurn]]));
  } else {
    getMainConversationPane()?.setTurns?.(new Map(preserved));
  }

  // 若真实原生 userMessage 尚未写入目标轮（如 Codex/Claude HTTP 200 先于原生推送，或 404 sendState 恢复），
  // 用已确认的发送回执投影在同一帧补上新消息气泡（保留原附件），原生到达后按 clientId 自动无感去重接替。
  const hasNativeUserInTarget = Boolean(targetTurn && (
    (effectiveClientId && acceptedSendItem(targetTurn.items || [], effectiveClientId))
    || (resultItem && (targetTurn.items || []).some(item => item.id === resultItem.id))
  ));
  if (!hasNativeUserInTarget && effectiveClientId && (effectivePrompt || effectiveQuotes.length || attachments?.content?.length)) {
    confirmSendDisplay(
      {
        threadId,
        clientUserMessageId: effectiveClientId,
        prompt: effectivePrompt,
        ...(effectiveQuotes.length ? { quotes: effectiveQuotes } : {}),
        ...(attachments?.content?.length ? { preservedContent: attachments.content } : {}),
        ...(attachments?.fileAttachments?.length ? { fileAttachments: attachments.fileAttachments } : {}),
        ...(attachments?.remoteImages?.length ? { remoteImages: attachments.remoteImages } : {}),
        ...(attachments?.remoteVideos?.length ? { remoteVideos: attachments.remoteVideos } : {}),
      },
      {
        ok: true,
        threadId,
        deliveryState: "accepted",
        clientUserMessageId: effectiveClientId,
        ...(newTurnId ? { turnId: newTurnId } : {}),
        ...(result?.messageId ? { messageId: result.messageId } : {}),
      },
      { appendTail: !newTurnId }
    );
  }

  const alreadyTerminal = Boolean(targetTurn && ["completed", "failed", "interrupted"].includes(targetTurn.status));
  if (thread?.id === threadId) {
    const patch = {
      messageEditReady: false,
      editableMessage: null,
      ...(!alreadyTerminal ? {
        status: { type: "active" },
        lastTurnOutcome: null,
        passiveActiveTurnId: null,
        passiveStartedAtMs: null
      } : {})
    };
    mainPane?.patchThread?.(patch, { threadId, syncLive: false });
    if (!alreadyTerminal) {
      if (mainPane?.state) {
        mainPane.state.notifiedStatus = { type: "active" };
        mainPane.state.statusVersion += 1;
        mainPane.state.notifiedPassiveTurnId = null;
        mainPane.state.notifiedPassiveStartedAtMs = null;
      }
    }
    if (typeof syncEditableMessageMetadata === "function") syncEditableMessageMetadata();
  }
  if (typeof getMainConversationPane === "function") {
    getMainConversationPane()?.syncLiveStore?.({
      broadcast: true,
      touchTurns: [...removedIds, ...(newTurnId ? [newTurnId] : [])],
      touchFields: Array.isArray(currentOrder) ? ["$session:claudeOrder"] : null
    });
  }

  if (effectiveClientId) markMessageEditApplied(threadId, effectiveClientId);
  settleLocalEditRevertAfterApply(threadId, effectiveClientId);
  mainPane?.setFollowMessages?.(true);
  updateComposer();
  renderMessages();
  return { applied: true, rendered: true, needsFullSelect: false };
}
export function beginMessageEdit(threadId, item) {
  const { selectedId, thread } = readMainSessionState();
  const metadata = item?.messageMetadata;
  // ARCH-003 单源门禁：由 core/action-guards.js::canEditLastMessage 统一裁决编辑前置条件
  // （含会话归属、可编辑标记、只读/断线、运行/压缩、待审批请求与忙态），消除与动作栏的判定漂移；
  // 已处于编辑态时仍保留下方“回焦当前编辑器”的用户体验。
  const editGuard = typeof actionGuards.canEditLastMessage === "function"
    ? actionGuards.canEditLastMessage({
        thread,
        threadId: threadId || null,
        connected: Boolean(getConnected()),
        readOnly: Boolean(threadReadOnly(threadId)),
        creating: false,
        hasThread: Boolean(threadId && threadId === selectedId && thread?.id === threadId),
        supportsEdit: Boolean(threadSentMessageEditAllowed(threadId)),
        isLastUserMessageEditable: metadata?.editable === true,
        running: Boolean(isActiveThread()),
        compacting: Boolean(compactionLocked()),
        editingMessage: false,
        editingQueued: false,
        busySending: Boolean(getBusy()),
        busyStopping: Boolean(getStopping()),
        pendingReceipt: Boolean(pending)
      })
    : {
        allowed: !(threadId !== selectedId || thread?.id !== threadId || metadata?.editable !== true
          || threadReadOnly(threadId) || !threadSentMessageEditAllowed(threadId)
          || !getConnected() || getBusy() || getStopping() || pending || compactionLocked() || isActiveThread())
      };
  if (!editGuard.allowed) return;
  if (editingMessage || editingQueuedMessage) {
    if (editingMessage?.input) editingMessage.input.focus();
    else focusPromptEditor(getMainPaneRef("prompt"), { intent: "user-edit" });
    return;
  }
  rememberDraft();
  // 用户拍板 OPT-011（第 3 项）：行内编辑仅取纯提问文本，既有引用由编辑器顶部精简胶囊条承载，
  // 支持查看与点 × 移除，不支持编辑态新划词。
  const text = typeof messageEditText === "function" ? messageEditText(item) : messageCopyText(item);
  const allQuotes = Array.isArray(item.quotedReferences) && item.quotedReferences.length
      && typeof extractEditableQuotesFromItem === "function" && typeof textContent === "function"
    ? extractEditableQuotesFromItem(item, textContent(item))
    : [];
  // 历史行内编辑器顶部胶囊栏仅承载顶部块级引用；行内短引用已内联在正文中自由可编，提交时按无歧义对齐保留。
  const { topQuotes: quotes, inlineQuotes } = typeof splitQuotesByPlacement === "function"
    ? splitQuotesByPlacement(allQuotes)
    : { topQuotes: allQuotes, inlineQuotes: [] };
  const needsClientId = thread.capabilities?.messageEditHistory === true
    || session?.capabilities?.queueSendRecovery === true
    || antigravityThreadId(threadId) || claudeThreadId(threadId);
  const isQuoteOwnedMention = part => Boolean(
    part?.type === "mention"
    && (
      (Array.isArray(item.quotedReferences) && item.quotedReferences.length
        && typeof isMentionOwnedByWorkspaceQuotes === "function"
        && isMentionOwnedByWorkspaceQuotes(part.path || "", item.quotedReferences, thread?.cwd || ""))
      || (typeof isMentionOwnedByInlineFileMentions === "function"
        && isMentionOwnedByInlineFileMentions(part.path || "", text, thread?.cwd || ""))
    )
  );
  // 剔除归属于原 workspaceFile 引用及正文行内 `@path` 提及的原生 mention，防止行内编辑删除该引用或 `@path` 重发后确认帧闪现幽灵附件芯片。
  const preservedContent = Array.isArray(item.content)
    ? item.content.filter(part => part && part.type !== "text" && !isQuoteOwnedMention(part)) : [];
  const preservedFileAttachments = Array.isArray(item.fileAttachments)
    ? item.fileAttachments.filter(file => !isQuoteOwnedMention({ type: "mention", ...(file || {}) })) : [];
  const preservedAttachments = {
    ...(preservedContent.length ? { content: preservedContent } : {}),
    ...(preservedFileAttachments.length ? { fileAttachments: preservedFileAttachments } : {}),
    ...(Array.isArray(item.remoteImages) && item.remoteImages.length ? { remoteImages: item.remoteImages } : {}),
    ...(Array.isArray(item.remoteVideos) && item.remoteVideos.length ? { remoteVideos: item.remoteVideos } : {}),
  };
  editingMessage = {
    threadId, turnId: metadata.turnId, messageId: metadata.messageId,
    text, originalText: text, quotes, originalQuotes: quotes.map(entry => ({ ...entry })),
    inlineQuotes,
    error: "", submitting: false, progressStage: "", reverted: false,
    ...(Object.keys(preservedAttachments).length ? { preservedAttachments } : {}),
    ...(thread.editHistoryHead ? { historyHead: thread.editHistoryHead } : {}),
    ...(needsClientId ? { clientUserMessageId: randomId() } : {})
  };
  closeComposerMenus(); updateComposer(); renderMessages();
  editingMessage.input?.focus({ preventScroll: true });
}
export function cancelMessageEdit({ focus = true } = {}) {
  if (!editingMessage) return;
  setEditingMessage(null);
  updateComposer(); scheduleMessages();
  if (focus) {
    focusPromptEditor(getMainPaneRef("prompt"), { intent: "passive-restore" });
  }
}
function editProgressText(stage) {
  switch (stage) {
    case "rewinding": return "正在回退本轮，请勿重复发送。";
    case "reconnecting": return "正在重新连接，请勿重复发送。";
    case "sending": return "正在发送并确认送达，请勿重复发送。";
    default: return "正在确认送达，请勿重复发送。";
  }
}
export function applyMessageEditProgress(threadId, stage) {
  if (!editingMessage || editingMessage.threadId !== threadId) return;
  const next = typeof stage === "string" ? stage : "";
  if (editingMessage.progressStage === next) return;
  editingMessage.progressStage = next;
  updateMessageEditor();
}
function messageEditStale(edit) {
  const { thread, turns } = readMainSessionState();
  if (thread?.capabilities?.messageEditHistory === true) {
    // Codex 和 Claude 均保留开始编辑时的原生历史头；其他端新增内容后需重新核对编辑目标。
    const item = turns.get(edit.turnId)?.items?.find(item => item.id === edit.messageId && item.type === "userMessage");
    return !edit.historyHead || edit.historyHead !== thread.editHistoryHead || item?.messageMetadata?.editable !== true;
  }
  return (Object.hasOwn(thread || {}, "editableMessage")
      && (thread.editableMessage?.turnId !== edit.turnId || thread.editableMessage?.messageId !== edit.messageId))
    || Boolean(edit.historyHead && thread?.editHistoryHead && edit.historyHead !== thread.editHistoryHead);
}
export function updateMessageEditor({ followEnd = false } = {}) {
  const edit = editingMessage;
  if (!edit?.form) return;
  const { thread } = readMainSessionState();
  resizeEditorInput(edit.input, { followEnd });
  const submitting = Boolean(
    edit.submitting
    || (pending && pending.action === "editMessage" && pending.payload?.threadId === edit.threadId)
  );
  const locked = getBusy() || !!pending || submitting;
  const stale = messageEditStale(edit);
  const unavailable = !getConnected() || threadReadOnly(edit.threadId) || !threadSentMessageEditAllowed(edit.threadId)
    || getStopping() || compactionLocked() || isActiveThread() || stale;
  const { selectedModel: chosenModel, selectedEffort: chosenEffort } = readMainComposerState();
  const unsupportedModelSettings = !!(chosenModel && chosenModel !== thread?.model
    || chosenEffort && chosenEffort !== thread?.reasoningEffort)
    && thread?.capabilities?.messageEditModelSettings !== true && session?.capabilities?.messageEditModelSettings !== true;
  const hasTopQuotes = Array.isArray(edit.quotes) && edit.quotes.length > 0;
  const activeInlineQuotes = typeof reconcileInlineQuotesForPlainEdit === "function"
    ? reconcileInlineQuotesForPlainEdit(edit.text, edit.originalText || "", edit.inlineQuotes || [])
    : [];
  const hasQuotes = hasTopQuotes || activeInlineQuotes.length > 0;
  if (hasTopQuotes && typeof renderComposerQuotesBar === "function") {
    // 仅当存在引用时才在 <form class="message-editor"> 顶部挂载胶囊条，无引用时保持原有 DOM 结构 [input, actions]。
    if (!edit.quotesBar) edit.quotesBar = element("div", "composer-context-bar message-editor-quotes");
    if (edit.quotesBar.parentNode !== edit.form && typeof edit.form.insertBefore === "function") {
      edit.form.insertBefore(edit.quotesBar, edit.input);
    }
    const ownerPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
    // 实时重算当前编辑锁定态，绝不依赖打开预览当次渲染捕获的陈旧 locked/unavailable 闭包。
    const canMutateEditQuotes = () => {
      if (editingMessage !== edit) return false;
      const curSubmitting = Boolean(
        edit.submitting
        || (pending && pending.action === "editMessage" && pending.payload?.threadId === edit.threadId)
      );
      if (getBusy() || !!pending || curSubmitting) return false;
      return Boolean(
        getConnected() && !threadReadOnly(edit.threadId) && threadSentMessageEditAllowed(edit.threadId)
        && !getStopping() && !compactionLocked() && !isActiveThread() && !messageEditStale(edit)
      );
    };
    renderComposerQuotesBar(edit.quotesBar, edit.quotes, {
      disabled: locked || unavailable,
      compactSummary: false,
      ownerPaneId: ownerPane?.id || "main",
      pane: ownerPane,
      onRemove: quote => {
        if (!canMutateEditQuotes()) return;
        edit.quotes = (edit.quotes || []).filter(entry => entry.id !== quote.id);
        edit.error = "";
        updateMessageEditor();
      },
      onClearAll: () => {
        if (!canMutateEditQuotes()) return;
        edit.quotes = [];
        edit.error = "";
        updateMessageEditor();
      }
    });
  } else if (edit.quotesBar?.parentNode) {
    if (typeof closeQuotePreviewPopover === "function") {
      closeQuotePreviewPopover({ immediate: true, container: edit.quotesBar });
    }
    edit.quotesBar.remove?.();
  }
  // 用户要求（2026-12-08）：历史消息行内编辑同样拦截 `/goal` + 引用组合，禁用发送并在状态行给出明确提示；
  // 同步核对：submitMessageEdit、session-composer.js、quotes/model.js 与 crates/elves-harness/src/quote_refs.rs。
  const isGoalPrompt = value => (typeof isGoalSlashPrompt === "function"
    ? isGoalSlashPrompt(value)
    : /^\/goal(?=\s|$)/i.test(String(value ?? "").trimStart()));
  const goalQuoteConflict = hasQuotes && isGoalPrompt(edit.text);
  // 用户要求（2026-12-09）：纯图片或纯音频/视频/PDF 附件消息（无文字正文）在历史行内编辑时同样允许直接重发；
  // Claude 后端仅通过 retain_history_files 保留文件附件，Antigravity / Codex 可完整保留图片、文件及外部多模态媒体。
  const hasPreservedAttachments = Boolean(
    edit.preservedAttachments && (
      claudeThreadId(edit.threadId)
        ? (Array.isArray(edit.preservedAttachments.fileAttachments) && edit.preservedAttachments.fileAttachments.length > 0)
        : (
          (Array.isArray(edit.preservedAttachments.content) && edit.preservedAttachments.content.length > 0)
          || (Array.isArray(edit.preservedAttachments.fileAttachments) && edit.preservedAttachments.fileAttachments.length > 0)
          || (Array.isArray(edit.preservedAttachments.remoteImages) && edit.preservedAttachments.remoteImages.length > 0)
          || (Array.isArray(edit.preservedAttachments.remoteVideos) && edit.preservedAttachments.remoteVideos.length > 0)
        )
    )
  );
  const inProgress = submitting || !!pending;
  const onboarding = !inProgress && edit.onboarding ? edit.onboarding : null;
  const sendDisabled = locked || unavailable || unsupportedModelSettings || goalQuoteConflict
    || Boolean(onboarding?.launching)
    || (!edit.text.trim() && !hasQuotes && !hasPreservedAttachments);
  edit.form.setAttribute("aria-busy", String(locked));
  edit.input.readOnly = locked || unavailable;
  // 遵循 DESIGN.md 第 30/49 条：提交期间对编辑区发送按钮启用锁宽 loading 态，避免按钮尺寸跳动与重复提交；
  // 用户要求编辑会话消息发送中转圈同步使用方案 B 星轨彗星（sessionActive），与主编辑区发送按钮保持一致。
  if (typeof setButtonLoading === "function") {
    setButtonLoading(edit.send, submitting, {
      busyLabel: "正在提交修改后的消息",
      disabled: sendDisabled,
      loadingIcon: "sessionActive",
    });
  } else {
    edit.send.disabled = sendDisabled;
  }
  edit.cancel.disabled = locked;
  // 用户确认方案 1（2026-12-10）：当 Antigravity 末条消息编辑因实例未完成首次 CLI 引导而失败时，
  // 独立折行渲染引导提示区（不挤压底部取消/发送按钮行，遵循 DESIGN.md 第 31.1 条）；
  // Windows 本机桌面端提供「打开终端完成引导」直启纯 agy 终端（不锁当前会话）+ 备选「复制命令」，
  // 远程 PC 网页、手机网页、PWA 与 Android 屏蔽本机终端入口，改为展示引导命令与「复制命令」。
  const canLaunchOnboardingTerminal = Boolean(
    session?.transport === "desktop" && session?.capabilities?.agyOnboardingTerminal === true
  );
  if (onboarding && edit.actions) {
    if (!edit.onboardingBox) {
      const box = element("div", "message-editor-onboarding");
      box.id = `message-editor-onboarding-${randomId()}`;
      box.setAttribute("role", "alert");
      const head = element("div", "message-editor-onboarding-head");
      const warnIcon = element("span", "message-editor-onboarding-icon");
      warnIcon.append(icon("warning"));
      const text = element("span", "message-editor-onboarding-text");
      head.append(warnIcon, text);
      const cmd = element("code", "message-editor-onboarding-cmd");
      const bar = element("div", "message-editor-onboarding-actions");
      const openBtn = createButton({
        label: "打开终端完成引导",
        accessibleLabel: "在本机终端打开 Antigravity CLI 完成首次引导",
        title: false,
        variant: "secondary",
        size: "sm",
        compact: true,
        icon: "terminal",
        loadingIcon: "sessionActive",
        className: "message-editor-onboarding-open",
        onClick: () => void launchAgyOnboardingTerminal(edit),
      });
      const copyBtn = createButton({
        label: "复制命令",
        accessibleLabel: "复制 Antigravity 首次引导命令",
        title: false,
        variant: "secondary",
        size: "sm",
        compact: true,
        icon: "copy",
        className: "message-editor-onboarding-copy",
        onClick: async () => {
          const targetOnboarding = edit.onboarding;
          const command = targetOnboarding?.command || "";
          if (!command) return;
          const copied = await copyText(command);
          if (!copied && editingMessage === edit && edit.onboarding === targetOnboarding) {
            targetOnboarding.revealCommand = true;
            updateMessageEditor();
          }
        },
      });
      bar.append(openBtn, copyBtn);
      box.append(head, cmd, bar);
      edit.onboardingBox = box;
      edit.onboardingText = text;
      edit.onboardingCmd = cmd;
      edit.onboardingOpenBtn = openBtn;
      edit.onboardingCopyBtn = copyBtn;
      edit.onboardingActions = bar;
    }
    if (edit.onboardingBox.parentNode !== edit.form && typeof edit.form.insertBefore === "function") {
      edit.form.insertBefore(edit.onboardingBox, edit.actions);
    }
    const labelText = onboarding.instanceLabel ? `（${onboarding.instanceLabel}）` : "";
    const hasCommand = Boolean(onboarding.command);
    if (canLaunchOnboardingTerminal) {
      edit.onboardingText.textContent = onboarding.launchError
        ? (hasCommand
          ? `${onboarding.launchError}；也可复制下方命令在终端手动完成引导。`
          : `${onboarding.launchError}；请在对应终端手动运行一次 agy 完成首次引导后重试。`)
        : onboarding.launched
          ? `已在终端启动 Antigravity CLI${labelText}，请完成首次引导并关闭终端后，再点击发送重试。`
          : `当前 Antigravity 实例${labelText}尚未完成首次 CLI 引导，无法执行编辑。请先打开终端完成引导并关闭终端后重试。`;
    } else {
      edit.onboardingText.textContent = hasCommand
        ? `当前 Antigravity 实例${labelText}尚未完成首次 CLI 引导，无法执行编辑。请在宿主机终端运行以下命令完成引导并退出后重试：`
        : (onboarding.message || `当前 Antigravity 实例${labelText}尚未完成首次 CLI 引导，请在宿主机终端运行一次 agy 完成引导并退出后重试。`);
    }
    const showCmd = hasCommand
      && (!canLaunchOnboardingTerminal || Boolean(onboarding.launchError) || Boolean(onboarding.revealCommand));
    edit.onboardingCmd.textContent = showCmd ? onboarding.command : "";
    edit.onboardingCmd.hidden = !showCmd;
    edit.onboardingOpenBtn.hidden = !canLaunchOnboardingTerminal;
    if (typeof setButtonLoading === "function") {
      setButtonLoading(edit.onboardingOpenBtn, Boolean(onboarding.launching), {
        busyLabel: "正在打开引导终端",
        disabled: Boolean(onboarding.launching) || locked || unavailable,
        loadingIcon: "sessionActive",
      });
    } else {
      edit.onboardingOpenBtn.disabled = Boolean(onboarding.launching) || locked || unavailable;
    }
    edit.onboardingCopyBtn.hidden = !hasCommand;
    edit.onboardingCopyBtn.classList?.toggle?.("ui-button--text", canLaunchOnboardingTerminal);
    edit.onboardingCopyBtn.classList?.toggle?.("text-button", canLaunchOnboardingTerminal);
    edit.onboardingCopyBtn.classList?.toggle?.("ui-button--secondary", !canLaunchOnboardingTerminal);
    edit.onboardingActions.hidden = edit.onboardingOpenBtn.hidden && edit.onboardingCopyBtn.hidden;
    edit.onboardingBox.hidden = false;
  } else if (edit.onboardingBox?.parentNode) {
    edit.onboardingBox.remove?.();
  }
  edit.status.classList?.toggle?.("error-text", !inProgress);
  edit.status.textContent = inProgress ? editProgressText(edit.progressStage) : (edit.error
    || (goalQuoteConflict ? "目标模式暂不支持附带引用，请先移除引用或取消目标前缀。"
      : unsupportedModelSettings ? "当前服务版本不支持编辑消息时切换模型或思考深度，请更新程序后再发送。"
      : unavailable ? "会话状态已变化，暂不能重新发送。可取消后重新编辑。" : ""));
  edit.status.hidden = !edit.status.textContent;
  // 用户要求（2026-12-02）：优先不回退工作区文件，但若对接引擎回退会连带回滚文件（如 Antigravity /rewind，
  // 服务端声明 messageEditRevertsFiles: true），须在编辑框按钮行左侧明确提示；存在状态/错误提示时让位于状态文本。
  if (edit.hint) {
    edit.hint.hidden = thread?.capabilities?.messageEditRevertsFiles !== true
      || !!edit.status.textContent || Boolean(onboarding);
  }
  // 无障碍关联：拼接全部当前可见描述节点（引导区、状态/校验错误文本、文件回退提示），避免状态并存时漏读原因。
  const describedBy = [
    onboarding && edit.onboardingBox?.id ? edit.onboardingBox.id : "",
    !edit.status.hidden && edit.status.id ? edit.status.id : "",
    edit.hint && !edit.hint.hidden && edit.hint.id ? edit.hint.id : "",
  ].filter(Boolean).join(" ");
  for (const control of [edit.input, edit.send]) {
    if (describedBy) control.setAttribute("aria-describedby", describedBy);
    else control.removeAttribute("aria-describedby");
  }
}
export function messageEditor() {
  const edit = editingMessage;
  if (!edit.form) {
    const form = element("form", "message-editor");
    const input = element("textarea", "message-editor-input");
    input.setAttribute("aria-label", readMainSessionState().thread?.capabilities?.messageEditHistory === true ? "编辑历史消息" : "编辑最后一条消息");
    input.value = edit.text; input.rows = 2;
    // 行内编辑器的“取消”与“发送”均为带文字按钮，均显式关闭原生 title，保留 aria-label。
    const cancel = createButton({
      label: "取消", accessibleLabel: "取消编辑消息", title: false, variant: "secondary", size: "sm", compact: true,
      className: "message-editor-cancel", onClick: () => cancelMessageEdit(),
    });
    // 用户要求编辑会话消息的发送中转圈同步采用方案 B 星轨彗星（sessionActive），与主编辑区发送按钮一致。
    const send = createButton({
      label: "发送", accessibleLabel: "发送修改后的消息", title: false, variant: "primary", size: "sm", compact: true,
      type: "submit", className: "message-editor-send", loadingIcon: "sessionActive",
    });
    const actions = element("div", "message-editor-actions");
    // 用户要求（2026-12-02）：当所对接引擎编辑提交会回退工作区文件时，在按钮行左侧给出明确提示；
    // Codex/Claude 等不回退文件的引擎默认隐藏该节点，保持原有简洁布局。
    // 图标由独立首行等高容器 .message-editor-hint-icon 承载，不给 .ui-icon 自身加边距（遵循 DESIGN.md 第 12.1 条）。
    const hint = element("small", "message-editor-hint");
    hint.id = `message-editor-hint-${randomId()}`;
    const hintIcon = element("span", "message-editor-hint-icon");
    hintIcon.append(icon("warning"));
    hint.append(hintIcon, element("span", "", "提交会回退本轮已修改的文件"));
    hint.hidden = true;
    const status = element("small", "message-editor-status error-text");
    status.id = `message-editor-status-${randomId()}`;
    status.setAttribute("role", "status"); status.hidden = true;
    actions.append(hint, status, cancel, send);
    form.append(input, actions);
    form.onsubmit = event => { event.preventDefault(); void submitMessageEdit(); };
    // 历史消息编辑与主输入框共用滚动约束：实际输入才跟随末尾，状态刷新及撤销不改变阅读位置。
    input.oninput = event => {
      edit.text = input.value; edit.error = "";
      updateMessageEditor({ followEnd: !["historyUndo", "historyRedo"].includes(event.inputType) });
    };
    input.onkeydown = event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape" && !getBusy() && !pending) { event.preventDefault(); cancelMessageEdit(); return; }
      // 用户拍板（OPT-010，2026-12-08）：历史消息行内编辑框同步跟随发送快捷键设置，
      // 避免切换为 Enter 发送后按 Ctrl + Enter 换行却误触发历史提交/文件回退；Enter 模式下同步保留 Shift + Enter 兼容换行。
      const shortcutMode = normalizeSendShortcut(sharedSettingsState.settings?.sendShortcut);
      const enterAction = resolveSendShortcutAction(event, {
        mode: shortcutMode,
        isComposing: false,
        allowShiftEnterNewline: true,
        touchOnly: isAndroidContainer() || isTouchOnlyShortcutEnvironment(),
        isAppleTouch: isAppleTouchShortcutPlatform()
      });
      if (enterAction === "send") {
        event.preventDefault();
        if (!edit.send?.disabled) void submitMessageEdit();
      } else if (enterAction === "newline" && (event.ctrlKey || event.metaKey)) {
        // 原生 <textarea> 不会对 Ctrl/⌘ + Enter 自动插入换行，手动在选区处插入 \n 并保留撤销栈；
        // 提交中或不可编辑的 readOnly 态严格拦截，防止 setRangeText 绕过只读限制改写文本。
        event.preventDefault();
        if (input.readOnly || input.disabled) return;
        let inserted = false;
        try {
          inserted = typeof document.execCommand === "function" && document.execCommand("insertText", false, "\n");
        } catch {}
        if (!inserted) {
          const start = Number.isInteger(input.selectionStart) ? input.selectionStart : input.value.length;
          const end = Number.isInteger(input.selectionEnd) ? input.selectionEnd : start;
          input.setRangeText("\n", start, end, "end");
        }
        edit.text = input.value;
        edit.error = "";
        updateMessageEditor({ followEnd: true });
      } else if (enterAction === "ignore") {
        event.preventDefault();
      }
    };
    Object.assign(edit, { form, input, actions, send, cancel, status, hint });
  }
  updateMessageEditor();
  return edit.form;
}
export function applyAgyOnboardingFailure(threadId, detail) {
  if (!editingMessage || editingMessage.threadId !== threadId) return false;
  editingMessage.error = "";
  editingMessage.onboarding = {
    message: String(detail?.message || "").trim(),
    command: String(detail?.onboardingCommand || "").trim(),
    instanceLabel: String(detail?.instanceLabel || "").trim(),
    launching: false,
    launched: false,
    launchError: "",
    revealCommand: false,
  };
  updateMessageEditor();
  return true;
}
async function launchAgyOnboardingTerminal(edit) {
  const targetOnboarding = edit?.onboarding || null;
  if (!edit || editingMessage !== edit || !targetOnboarding || targetOnboarding.launching) return;
  if (!(session?.transport === "desktop" && session?.capabilities?.agyOnboardingTerminal === true)) return;
  if (getBusy() || getStopping() || pending || edit.submitting || !getConnected()
      || threadReadOnly(edit.threadId) || !threadSentMessageEditAllowed(edit.threadId)
      || compactionLocked() || isActiveThread() || messageEditStale(edit)) {
    updateMessageEditor();
    return;
  }
  targetOnboarding.launching = true;
  targetOnboarding.launchError = "";
  updateMessageEditor();
  try {
    const result = await api("/api/workspace/open-agy-onboarding", { threadId: edit.threadId });
    if (editingMessage === edit && edit.onboarding === targetOnboarding) {
      targetOnboarding.launched = true;
      targetOnboarding.launchError = "";
    }
    notice(result?.message || "已在终端启动 Antigravity CLI，请完成首次引导并关闭终端后点击发送重试。");
  } catch (error) {
    if (editingMessage === edit && edit.onboarding === targetOnboarding) {
      targetOnboarding.launchError = error?.message || "无法打开引导终端";
    } else {
      notice(error?.message || "无法打开引导终端", true);
    }
  } finally {
    if (editingMessage === edit && edit.onboarding === targetOnboarding) {
      targetOnboarding.launching = false;
      updateMessageEditor();
    }
  }
}
export function queuedEditSubmittingAction(pane = null) {
  const isSidePane = Boolean(pane && !pane.primaryMain);
  const edit = isSidePane ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage;
  const threadId = isSidePane ? (pane.threadId || "") : readMainSessionState().selectedId;
  const activeReceipt = isSidePane ? (threadId ? receiptForPayload({ threadId }) : null) : pending;
  const isBusy = isSidePane
    ? Boolean(pane.composer?.state?.sending || (threadId ? receiptActivityForThread(threadId)?.busy : false))
    : getBusy();
  if (edit?.state !== "editing" || !isBusy || edit.threadId !== threadId
      || !queuedActionBusy.has(`${edit.threadId}:${edit.message.id}`)
      || activeReceipt?.deviceId !== session?.device.id || activeReceipt?.payload?.threadId !== edit.threadId
      || activeReceipt.payload.editId !== edit.editId) return "";
  return ["cancelQueuedEdit", "editQueued"].includes(activeReceipt.action) ? activeReceipt.action : "";
}
async function submitMessageEdit() {
  const edit = editingMessage;
  const mainState = readMainSessionState();
  const thread = mainState.thread;
  if (!edit || getBusy() || getStopping() || pending || edit.submitting || edit.onboarding?.launching
      || threadReadOnly(edit.threadId) || !threadSentMessageEditAllowed(edit.threadId) || !getConnected()
      || edit.threadId !== mainState.selectedId || thread?.id !== mainState.selectedId || compactionLocked() || isActiveThread()) return;
  if (messageEditStale(edit)) {
    edit.error = thread.capabilities?.messageEditHistory === true
      ? "会话历史已变化，请取消后重新编辑。" : "最后一条消息已变化，请取消后重新编辑。";
    updateMessageEditor(); return;
  }
  const prompt = edit.text.trim(), version = mainState.selectionVersion;
  const reconciledInlineQuotes = typeof reconcileInlineQuotesForPlainEdit === "function"
    ? reconcileInlineQuotesForPlainEdit(edit.text, edit.originalText || "", edit.inlineQuotes || [])
    : [];
  const combinedQuotes = [...(edit.quotes || []), ...reconciledInlineQuotes];
  const quotesPayload = typeof serializeQuotesPayload === "function" ? serializeQuotesPayload(combinedQuotes) : [];
  const hasPreservedAttachments = Boolean(
    edit.preservedAttachments && (
      claudeThreadId(edit.threadId)
        ? (Array.isArray(edit.preservedAttachments.fileAttachments) && edit.preservedAttachments.fileAttachments.length > 0)
        : (
          (Array.isArray(edit.preservedAttachments.content) && edit.preservedAttachments.content.length > 0)
          || (Array.isArray(edit.preservedAttachments.fileAttachments) && edit.preservedAttachments.fileAttachments.length > 0)
          || (Array.isArray(edit.preservedAttachments.remoteImages) && edit.preservedAttachments.remoteImages.length > 0)
          || (Array.isArray(edit.preservedAttachments.remoteVideos) && edit.preservedAttachments.remoteVideos.length > 0)
        )
    )
  );
  if (!prompt && !quotesPayload.length && !hasPreservedAttachments) { notice("请输入修改后的消息"); return; }
  const isGoalPrompt = value => (typeof isGoalSlashPrompt === "function"
    ? isGoalSlashPrompt(value)
    : /^\/goal(?=\s|$)/i.test(String(value ?? "").trimStart()));
  if (quotesPayload.length && isGoalPrompt(prompt)) {
    edit.error = "目标模式暂不支持附带引用，请先移除引用或取消目标前缀。";
    updateMessageEditor();
    return;
  }
  if (quotesPayload.length && session?.capabilities?.quotedReferences !== true) {
    edit.error = "当前运行的服务尚不支持编辑包含引用的消息，请更新程序后再发送。";
    updateMessageEditor();
    return;
  }
  const agyGoalControlError = antigravityThreadId(edit.threadId)
    && typeof antigravityUnsupportedGoalControl === "function"
    ? antigravityUnsupportedGoalControl(prompt, { backend: "antigravity" }) : "";
  if (agyGoalControlError) {
    edit.error = agyGoalControlError;
    updateMessageEditor();
    return;
  }
  const { selectedModel: chosenModel, selectedEffort: chosenEffort } = readMainComposerState();
  const model = chosenModel || (chosenEffort ? currentModelId() : ""), reasoningEffort = chosenEffort;
  const modelSettingsSupported = thread.capabilities?.messageEditModelSettings === true
    || session.capabilities?.messageEditModelSettings === true;
  if (!modelSettingsSupported && (chosenModel && chosenModel !== thread.model
      || chosenEffort && chosenEffort !== thread.reasoningEffort)) {
    updateMessageEditor(); return;
  }
  edit.error = "";
  edit.onboarding = null;
  edit.submitting = true;
  edit.progressStage = "";
  edit.reverted = false;
  closeComposerMenus();
  const submitScope = typeof privateInputScope === "function" ? privateInputScope(session) : "";
  const owner = captureReceiptOwner({ threadId: edit.threadId }), finishActivity = beginReceiptActivity(owner.payload);
  updateComposer();
  updateMessageEditor();
  let editCommitted = false;
  try {
    if (editingMessage !== edit || mainState.selectedId !== edit.threadId || version !== mainState.selectionVersion
        || threadReadOnly(edit.threadId) || !threadSentMessageEditAllowed(edit.threadId)
        || !getConnected() || compactionLocked() || isActiveThread())
      throw new Error("会话状态已变化，请重新核对后编辑");
    if (typeof noteLocalMessageEditStarted === "function")
      noteLocalMessageEditStarted(edit.threadId, edit.clientUserMessageId);
    const editResult = await mutate("editMessage", {
      threadId: edit.threadId, turnId: edit.turnId, messageId: edit.messageId, prompt,
      ...(quotesPayload.length ? { quotes: quotesPayload } : {}),
      ...(edit.historyHead ? { historyHead: edit.historyHead } : {}),
      ...(edit.clientUserMessageId ? { clientUserMessageId: edit.clientUserMessageId } : {}),
      ...(modelSettingsSupported && model ? { model } : {}),
      ...(modelSettingsSupported && reasoningEffort ? { reasoningEffort } : {})
    }, { reliable: true });
    editCommitted = true;
    // 用户要求（2026-12-03）：编辑消息确认送达后不走 selectThread(force: true) 清屏，
    // 而是原位保留编辑前历史与新发送气泡，随后用静默 reloadThread 对齐服务端元数据与分页游标。
    const handoff = typeof applyAcceptedMessageEdit === "function"
      ? applyAcceptedMessageEdit({
          threadId: edit.threadId, turnId: edit.turnId, messageId: edit.messageId,
          prompt, quotes: combinedQuotes, clientUserMessageId: edit.clientUserMessageId,
          originalAttachments: edit.preservedAttachments, result: editResult
        })
      : null;
    const sameScope = typeof privateInputScope !== "function" || privateInputScope(session) === submitScope;
    if (!handoff) {
      clearSentMessageDisplays(edit.threadId, { retire: true });
      if (editingMessage === edit) cancelMessageEdit({ focus: false });
      if (version === mainState.selectionVersion && mainState.selectedId === edit.threadId)
        await selectThread(edit.threadId, { closeSidebar: false, force: true });
    } else if (sameScope && mainState.selectedId === edit.threadId) {
      if (handoff.needsFullSelect) {
        await selectThread(edit.threadId, { closeSidebar: false, force: true });
      } else {
        await reloadThread();
      }
    }
    // 用户要求（2026-12-03）优化历史消息编辑响应速度：
    // 主会话详情同步完成后立即结束活动锁与编辑态，侧栏列表改为后台异步刷新，不再阻塞用户继续操作。
    void Promise.resolve(loadSidebar(null, { fresh: true })).catch(() => {});
  } catch (error) {
    // 仅在 editMessage 本身未提交成功时清理回声凭证；若 mutate 已成功、只是后续静默 reloadThread 偶发报错，
    // 必须保留刚建立的一次性回声凭证，避免晚到的 remote/threadReverted 误清屏。
    const revertRecorded = !editCommitted && !error.pendingFeedback && typeof noteLocalMessageEditFailed === "function"
      ? noteLocalMessageEditFailed(edit.threadId, edit.clientUserMessageId) : false;
    const wasReverted = edit.reverted === true || revertRecorded
      || !mainState.turns.has(edit.turnId) || /历史已回退/.test(String(error.message || ""));
    const sameScopeOnError = typeof privateInputScope !== "function" || privateInputScope(session) === submitScope;
    // 若历史已被引擎回退（本页在途收到回退证据、目标轮次已从 turns 移除或后端明确回报“历史已回退”）但后续发送失败，
    // 不得保留指向已消失轮次的幽灵编辑态锁死主输入框：自动退出行内编辑、将编辑文字回填至空主输入框并强刷会话。
    const revertedOutOfView = !editCommitted && editingMessage === edit && !error.pendingFeedback && wasReverted;
    if (revertedOutOfView) {
      const preserved = edit.text;
      const preservedQuotes = Array.isArray(edit.quotes) ? edit.quotes.map(entry => ({ ...entry })) : [];
      const preservedInline = typeof reconcileInlineQuotesForPlainEdit === "function"
        ? reconcileInlineQuotesForPlainEdit(preserved, edit.originalText || "", edit.inlineQuotes || [])
        : [];
      cancelMessageEdit({ focus: false });
      const promptEl = getMainPaneRef("prompt");
      const mainComposer = typeof getMainPaneComposer === "function" ? getMainPaneComposer() : null;
      const currentPromptText = promptEl
        ? (typeof promptPlainText === "function" ? promptPlainText(promptEl) : String(promptEl.value ?? promptEl.textContent ?? ""))
        : "";
      const hasInlineToken = Boolean(promptEl?.querySelector?.(".inline-skill, .inline-file, .inline-quote, .inline-goal, .inline-scheduled"));
      const hasMainQuotes = (Array.isArray(mainComposer?.state?.quotedReferences) && mainComposer.state.quotedReferences.length > 0)
        || (Array.isArray(mainComposer?.state?.selectedInlineQuotes) && mainComposer.state.selectedInlineQuotes.length > 0);
      if (version === mainState.selectionVersion && mainState.selectedId === edit.threadId
          && (preserved.trim() || preservedQuotes.length || preservedInline.length)
          && promptEl && !currentPromptText.trim() && !hasInlineToken && !hasMainQuotes
          && typeof writePromptContent === "function") {
        try {
          if (preservedInline.length) {
            // 将历史编辑中仍保留的行内短引用按精确 Unicode 码点 promptRange 剥离还原为主输入框原子芯片与 _offset。
            const trimmed = String(preserved || "").replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
            const chars = [...trimmed];
            const sortedInline = [...preservedInline].sort((a, b) => (a.promptRange?.[0] ?? 0) - (b.promptRange?.[0] ?? 0));
            let plainBuf = "";
            let cursor = 0;
            const restoredInline = [];
            for (const q of sortedInline) {
              const [start, end] = Array.isArray(q.promptRange) ? q.promptRange : [-1, -1];
              if (!Number.isInteger(start) || !Number.isInteger(end) || start < cursor || end <= start || end > chars.length) continue;
              if (start > cursor) plainBuf += chars.slice(cursor, start).join("");
              const { promptRange: _dropRange, ...rest } = q;
              restoredInline.push({ ...rest, placement: "inline", _offset: plainBuf.length, _order: restoredInline.length });
              cursor = end;
            }
            if (cursor < chars.length) plainBuf += chars.slice(cursor).join("");
            writePromptContent(promptEl, plainBuf, [], false, null, { inlineQuotes: restoredInline });
            mainComposer?.setSelectedInlineQuotes?.(restoredInline);
          } else if (preserved.trim()) {
            writePromptContent(promptEl, preserved, [], false, null);
          }
          if (preservedQuotes.length) mainComposer?.setQuotes?.(preservedQuotes, { remember: false });
          rememberDraft();
        } catch {}
      }
      notice(error.message || "历史已回退，修改后的消息未发送，可直接重新发送", true);
      if (sameScopeOnError && mainState.selectedId === edit.threadId)
        void Promise.resolve(selectThread(edit.threadId, { closeSidebar: false, force: true })).catch(() => {});
    } else if (!editCommitted && editingMessage === edit && !error.pendingFeedback) {
      const errorCode = error?.errorCode || error?.result?.errorCode || "";
      if (errorCode === "agyOnboardingRequired") {
        applyAgyOnboardingFailure(edit.threadId, {
          message: error.message || "",
          onboardingCommand: error?.onboardingCommand || error?.result?.onboardingCommand || "",
          instanceLabel: error?.instanceLabel || error?.result?.instanceLabel || "",
        });
      } else {
        edit.onboarding = null;
        edit.error = error.message;
      }
    } else {
      reportMutationError(error, owner);
      // 切走再迅速切回同一会话（editingMessage 已为空）且在途拦截过回退、随后发送失败时，同步重刷清理失效旧分支。
      if (!editCommitted && !error.pendingFeedback && wasReverted && sameScopeOnError && mainState.selectedId === edit.threadId)
        void Promise.resolve(selectThread(edit.threadId, { closeSidebar: false, force: true })).catch(() => {});
    }
  }
  finally {
    edit.submitting = false;
    edit.progressStage = "";
    finishActivity();
    updateComposer();
    updateMessageEditor();
    // 与 stopSessionGeneration 对齐：await reloadThread()/selectThread() 期间 busy 为 true 会经 history-view.js 的 !busy 隐藏编辑按钮，
    // 解除活动锁后补调 scheduleMessages，避免编辑重发收尾后正文停留在无编辑按钮的旧 DOM。
    if (readMainSessionState().selectedId === edit.threadId && typeof scheduleMessages === "function") scheduleMessages();
  }
}
