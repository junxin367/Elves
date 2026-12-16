// 队列共享状态：拖拽排序、队列快照版本与已通知内容，以及排队编辑的状态与校验。

import { performAndroidHapticFeedback } from "../../../../../assets/harness/platform.js";
import { sha256Hex } from "../../../../../assets/harness/sha256.js";
import { updateComposer } from "../core/actions";
import { getMainConversationPane, readMainSessionState, scheduleInitializedMainPaneMessages } from "../core/pane-registry";
import { validFileMentionSelection } from "../../../../../assets/harness/features/composer/file-mentions.js";
import { composerPrompt } from "../composer/prompt-serializer";
import { validQueuedImageSources, validSkillSelection } from "../conversation/pending-state";
import { visibleQueueMessageKey } from "../conversation/session-model";
import { validOptionalInlineQuotes } from "../../../../../assets/harness/features/quotes/model.js";

export let editingQueuedMessage: any = null;
const paneEditingQueuedMessages = new Map<any, any>();
export function setEditingQueuedMessage(value?: any): any {
  const previous = editingQueuedMessage;
  editingQueuedMessage = value;
  // history-view.js 的消息操作栏以 !editingQueuedMessage 门控编辑按钮；
  // 退出排队编辑（提交/撤销/取消/结案）时通知已初始化且仍有正文的主面板重绘，切会话 resetMessages 后 turns 为空不误触发。
  if (previous && !value) {
    scheduleInitializedMainPaneMessages({ requireTurns: true, threadId: previous.threadId || "" });
  }
  return editingQueuedMessage;
}
// 侧边会话与主会话各自独立维护当前正在编辑的排队消息，避免同文档多面板互相覆盖或误解锁；
// 主面板沿用 editingQueuedMessage 单例保持全量兼容，侧边面板按 pane 实例隔离。
export function getPaneEditingQueuedMessage(pane: any = null): any {
  if (!pane || pane.primaryMain) return editingQueuedMessage;
  return paneEditingQueuedMessages.get(pane) || null;
}
export function setPaneEditingQueuedMessage(pane?: any, value?: any): any {
  if (!pane || pane.primaryMain) return setEditingQueuedMessage(value);
  if (value) paneEditingQueuedMessages.set(pane, value);
  else paneEditingQueuedMessages.delete(pane);
  return value || null;
}
export function clearPaneEditingQueuedMessages(): any {
  paneEditingQueuedMessages.clear();
}
export function refreshQueuePaneComposer(pane: any = null): any {
  if (pane && !pane.primaryMain) {
    if (!pane.disposed) pane.composer?.updateComposer?.();
    return;
  }
  updateComposer();
}
export function resolveQueuePaneThread(pane: any = null, threadId: any = null): any {
  if (pane && !pane.primaryMain) {
    return pane.state?.thread?.id === threadId ? pane.state.thread : null;
  }
  return readMainSessionState().thread;
}
export function isQueuePaneBusy({ isSide = false, pane = null, threadId = "", getBusy, receiptActivityForThread }: any = {}): any {
  return isSide ? Boolean(pane?.composer?.state?.sending || (threadId && receiptActivityForThread(threadId)?.busy)) : getBusy();
}
export function editingQueuedPanesForEdit(edit?: any): any {
  const panes: any = [];
  if (!edit) return panes;
  for (const [pane, active] of [...paneEditingQueuedMessages.entries()]) {
    if (pane?.disposed) {
      paneEditingQueuedMessages.delete(pane);
      continue;
    }
    if (active === edit) panes.push(pane);
  }
  return panes;
}
export const queuedEdits = new Map<any, any>();
export const queuedEditActions = new Set<any>(["beginQueuedEdit", "editQueued", "cancelQueuedEdit", "dismissQueuedEdit"]);
export const queuedEditChecks = new Map<any, any>();
export let queuedEditCheckVersion: any = 0;
export function setQueuedEditCheckVersion(value?: any): any {
  return (queuedEditCheckVersion = value);
}
export function validQueuedMessageEdit(edit?: any, depth: any = 0): any {
  if (depth >= 32) return false;
  return (
    !!edit &&
    typeof edit.threadId === "string" &&
    typeof edit.editId === "string" &&
    typeof edit.deviceId === "string" &&
    typeof edit.message?.id === "string" &&
    typeof edit.originalText === "string" &&
    typeof edit.text === "string" &&
    validSkillSelection(edit.skills) &&
    validFileMentionSelection(edit.fileMentions) &&
    validOptionalInlineQuotes(edit.inlineQuotes) &&
    typeof edit.backup?.text === "string" &&
    validSkillSelection(edit.backup.skills) &&
    validFileMentionSelection(edit.backup.fileMentions) &&
    validOptionalInlineQuotes(edit.backup.inlineQuotes) &&
    (edit.backup.goalMode == null || (typeof edit.backup.goalMode === "string" && /^[a-zA-Z0-9-]{1,100}$/.test(edit.backup.goalMode))) &&
    (!(edit.imageRemoval === true || edit.imageEditing === true) || (validQueuedImageSources(edit.originalImageSources) && Array.isArray(edit.attachments))) &&
    !(edit.imageEditing === true && edit.imageRemoval !== true) &&
    (edit.previousEdit == null || validQueuedMessageEdit(edit.previousEdit, depth + 1)) &&
    ["starting", "editing"].includes(edit.state)
  );
}
// 用户要求（2026-12-09）：排队消息取回即为普通草稿，升级后自动清理旧版会话存储中的受限队列编辑残留。
export function restoreQueuedEdits(): any {
  try {
    sessionStorage.removeItem("elves-queue-edits");
  } catch {}
}
export async function queuedEditFingerprint(action?: any, payload?: any): Promise<any> {
  const parts: any = [
    action,
    action === "editQueued" ? payload.prompt.trim() : null,
    payload.retainedImageSources ?? null,
    (payload.images || []).map((image: any) => [image.name, image.mime, image.dataUrl, image.size]),
  ];
  const hasStagedOrLocalImages: any = (payload.images || []).some((image: any) => image?.staged != null || image?.localPath != null);
  if (hasStagedOrLocalImages || ["skills", "files", "retainedFileSources", "composerDraft", "quotes"].some((key: any) => Object.hasOwn(payload, key)))
    parts.push({
      skills: payload.skills ?? null,
      files: payload.files ?? null,
      retainedFileSources: payload.retainedFileSources ?? null,
      composerDraft: payload.composerDraft ?? null,
      quotes: payload.quotes ?? null,
      stagedImages: (payload.images || []).map((image: any) => image.staged ?? image.localPath ?? null),
    });
  const canonical = (value: any): any =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key: any) => [key, canonical(value[key])]),
          )
        : value;
  return sha256Hex(JSON.stringify(canonical(parts)));
}
export function syncEditableMessageMetadata(pane: any = null): any {
  // 任意历史编辑能力由逐条原生元数据提供；不能再用“最后一条”的单值覆盖全部消息。
  const targetPane: any = pane || getMainConversationPane();
  const state: any = targetPane?.state;
  const activeId: any = state ? state.threadId : readMainSessionState().selectedId;
  const activeThread: any = state ? state.thread : readMainSessionState().thread;
  const activeTurns: any = state ? state.turns : readMainSessionState().turns;
  if (activeThread?.capabilities?.messageEditHistory === true) return;
  if (activeThread?.id !== activeId || !Object.hasOwn(activeThread, "editableMessage")) return;
  if (!activeTurns || Object.isFrozen(activeTurns)) return;
  const editable: any = activeThread.editableMessage;
  let anyChanged: any = false;
  for (const [turnId, turn] of activeTurns) {
    let changed: any = false;
    const items: any = (turn.items || []).map((item: any) => {
      if (item.type !== "userMessage") return item;
      const allowed: any = editable?.turnId === turnId && editable.messageId === item.id;
      if (item.messageMetadata?.editable === allowed) return item;
      changed = true;
      return { ...item, messageMetadata: { ...item.messageMetadata, turnId, messageId: item.id, editable: allowed } };
    });
    if (changed) {
      activeTurns.set(turnId, { ...turn, items });
      anyChanged = true;
    }
  }
  if (anyChanged) targetPane?.syncLiveStore?.({ broadcast: false });
}

export let queueDrag: any = null,
  queueReorder: any = null;
// 重排预览按 threadId 独立 Map 隔离，避免主/侧双开并发重排不同会话队列时互相覆盖导致顺序闪烁回弹；
// 保留 queueReorder 兼容镜像供既有切片测试读取。
export const queueReorders = new Map<any, any>();
export function setQueueDrag(value?: any): any {
  return (queueDrag = value);
}
export function getQueueReorderFor(threadId?: any): any {
  if (!threadId) return null;
  return queueReorders.get(threadId) || (queueReorder?.threadId === threadId ? queueReorder : null);
}
export function setQueueReorderFor(threadId?: any, value?: any): any {
  const targetId: any = threadId || value?.threadId || null;
  if (targetId) {
    if (value) queueReorders.set(targetId, value);
    else queueReorders.delete(targetId);
  }
  queueReorder = queueReorders.values().next().value || null;
  return value || null;
}
export function clearQueueReorders(): any {
  queueReorders.clear();
  queueReorder = null;
}
export function setQueueReorder(value?: any): any {
  if (!value) {
    clearQueueReorders();
    return null;
  }
  if (value?.threadId) return setQueueReorderFor(value.threadId, value);
  return (queueReorder = value);
}
export let pendingSteer: any = null;
export function setPendingSteer(value?: any): any {
  return (pendingSteer = value);
}
export const queuedActionBusy = new Set<any>();
// 队列在途操作按 `${threadId}:${messageId}` 登记；按线程隔离查询，避免会话 A 的排队操作锁死会话 B 的排序、编辑或快捷取回。
export function hasQueuedActionBusyForThread(threadId?: any): any {
  if (!threadId || !queuedActionBusy.size) return false;
  const prefix = `${threadId}:`;
  for (const key of queuedActionBusy) {
    if (typeof key === "string" && key.startsWith(prefix)) return true;
  }
  return false;
}
export const sameQueueOrder = (left?: any, right?: any) => left.length === right.length && left.every((id?: any, index?: any) => id === right[index]);
export function moveQueueItem(ids?: any, messageId?: any, index?: any): any {
  const order: any = ids.filter((id: any) => id !== messageId);
  order.splice(Math.max(0, Math.min(index, order.length)), 0, messageId);
  return order;
}
export function moveQueueDrag(drag?: any): any {
  if (queueDrag !== drag || !drag.active) return;
  const previousOrder: any = [...drag.queue.children].map((row: any) => row.dataset.messageId);
  const rows: any = [...drag.queue.children].filter((row: any) => row !== drag.row);
  const before: any = rows.find((row: any) => {
    const rect: any = row.getBoundingClientRect();
    return drag.y < rect.top + rect.height / 2;
  });
  if (drag.row.nextElementSibling !== (before || null)) drag.queue.insertBefore(drag.row, before || null);
  const order: any = [...drag.queue.children].map((row: any) => row.dataset.messageId);
  drag.order = order;
  if (drag.userInitiated && !sameQueueOrder(previousOrder, order)) performAndroidHapticFeedback("drag-tick");
}
export function scrollQueueDrag(drag?: any): any {
  if (queueDrag !== drag || !drag.active || drag.frame != null) return;
  const scroll: any = drag.queue;
  if (!scroll || scroll.scrollHeight <= scroll.clientHeight) return;
  const rect: any = scroll.getBoundingClientRect();
  const direction: any = drag.y < rect.top + 28 ? -1 : drag.y > rect.bottom - 28 ? 1 : 0;
  if (!direction) return;
  drag.frame = requestAnimationFrame(() => {
    drag.frame = null;
    if (queueDrag !== drag) return;
    const before: any = scroll.scrollTop;
    scroll.scrollTop += direction * 8;
    if (before !== scroll.scrollTop) {
      moveQueueDrag(drag);
      scrollQueueDrag(drag);
    }
  });
}
export function queueSnapshotRemovedMessage(previous?: any, next?: any): any {
  const nextIds = new Set<any>((next || []).map(visibleQueueMessageKey).filter(Boolean));
  return (previous || []).some((message: any) => {
    const id: any = visibleQueueMessageKey(message);
    return id && !nextIds.has(id);
  });
}
export function queueMessageText(message?: any): any {
  return message?.text ?? message?.context?.prompt ?? message?.prompt ?? message?.message?.prompt ?? "";
}
// OPT-011：统一提取队列消息携带的结构化引用与纯提问正文，供队列展示、送达临时投影与引导投影共用，
// 避免带引用的队列项在临时气泡中重复把整段引用 Markdown 塞进提问气泡。
export function queueMessageQuotes(message?: any): any {
  if (Array.isArray(message?.context?.quotes) && message.context.quotes.length) return message.context.quotes;
  const draftQuotes: any = [
    ...(Array.isArray(message?.context?.composerDraft?.quotes) ? message.context.composerDraft.quotes : []),
    ...(Array.isArray(message?.context?.composerDraft?.inlineQuotes) ? message.context.composerDraft.inlineQuotes : []),
  ];
  if (draftQuotes.length) return draftQuotes;
  if (Array.isArray(message?.quotes) && message.quotes.length) return message.quotes;
  return [];
}
export function queueMessageDisplayPrompt(message?: any): any {
  const quotes: any = queueMessageQuotes(message);
  if (quotes.length && typeof message?.context?.composerDraft?.text === "string") {
    // 带引用队列项展示及引导/送达临时投影须经 composerPrompt 还原内联 $skill / /skill、@file 与行内短引用，避免芯片丢失。
    const skills: any = Array.isArray(message.context.composerDraft.skills) ? message.context.composerDraft.skills : [];
    const fileMentions: any = Array.isArray(message.context.composerDraft.fileMentions) ? message.context.composerDraft.fileMentions : [];
    const inlineQuotes: any = Array.isArray(message.context.composerDraft.inlineQuotes) ? message.context.composerDraft.inlineQuotes : [];
    return composerPrompt(message.context.composerDraft.text, skills, false, fileMentions, inlineQuotes).trim();
  }
  return queueMessageText(message);
}
// 参考 Codex App 支持连续切换编辑多条排队消息：用 previousEdit 链维护同会话已取回的编辑栈，
// 栈顶为当前输入框正在编辑的消息，提交或 Ctrl+Z 撤销后自动弹出并恢复上一条未完成的编辑。
export function queuedEditChain(edit?: any): any {
  const list: any = [],
    seen = new Set<any>();
  for (let node: any = edit; node && typeof node === "object" && !seen.has(node) && list.length < 32; node = node.previousEdit) {
    seen.add(node);
    list.push(node);
  }
  return list;
}
export function queuedEditById(threadId?: any, editId?: any): any {
  if (!threadId || !editId) return null;
  return queuedEditChain(queuedEdits.get(threadId)).find((edit: any) => edit.editId === editId) || null;
}
export function queuedEditContainsMessage(edit?: any, messageId?: any): any {
  return !!messageId && queuedEditChain(edit).some((node: any) => node.message?.id === messageId);
}
export function sanitizeQueuedEdit(edit?: any, depth: any = 0): any {
  if (!edit || typeof edit !== "object" || depth >= 32) return null;
  const { hydrating, completing, previousEdit, ...rest } = edit;
  return {
    ...rest,
    ...(edit.message ? { message: { ...edit.message } } : {}),
    ...(edit.backup ? { backup: { ...edit.backup } } : {}),
    ...(previousEdit ? { previousEdit: sanitizeQueuedEdit(previousEdit, depth + 1) } : {}),
  };
}
export function queuedEditAttachmentKeys(attachments?: any): any {
  return (Array.isArray(attachments) ? attachments : []).map((entry: any) =>
    JSON.stringify([
      entry?.kind || "",
      entry?.source || "",
      entry?.name || "",
      entry?.mime || "",
      entry?.size ?? null,
      entry?.dataUrl || "",
      entry?.staged || null,
      entry?.files || null,
      entry?.directories || null,
    ]),
  );
}
