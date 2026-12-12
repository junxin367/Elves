// 排队消息取回：用户要求取回排队消息后直接作为当前端的普通草稿，不做编辑态限制也不跨端自动拉回，
// 后续在对应端发送时按普通发送流程直接发送或继续排队。

import { attachmentsFromQueuedMessage } from "../../attachments.js";
import { isLocalInput } from "../../local-inputs.js";
import { notice } from "../../ui/notice.js";
import { closePopup } from "../../ui/popup.js";
import { closeComposerMenus, mutate, updateComposer } from "../../core/actions.js";
import {
  getConversationPanesForThread, getMainConversationPane, getMainPaneAttachments, getMainPaneRef,
  readMainComposerState, readMainSessionState
} from "../../core/pane-registry.js";
import { getBusy, getConnected, session, getStopping } from "../../core/state.js";
import { beginReceiptActivity, captureReceiptOwner, receiptActivityForThread } from "../conversation/receipt-context.js";
import { receiptForPayload } from "../conversation/receipt-registry.js";
import { restoreDraft } from "../composer/draft-restore.js";
import { MAX_FILE_MENTIONS } from "../composer/file-mentions.js";
import { queuedMessageInputDraft } from "../composer/input-content.js";
import {
  inputDraftEmpty, normalizeQueueInsertBeforeIds, persistQueuedEditDraft, persistQueuedEdits, recoveryGeneration, snapshotDraft,
  storeDraft, storedDraft
} from "../composer/drafts.js";
import { setSelectedEffort, setSelectedModel } from "../composer/options-state.js";
import { cancelPromptOptimizationForScope, promptOptimizationScopeKey } from "../composer/prompt-optimization-state.js";
import { focusPromptEditor, resizeComposerInput, resizeEditorInput } from "../composer/prompt-editor.js";
import { pending, reportMutationError } from "../conversation/pending-state.js";
import { editingMessage } from "../messages/message-edit.js";
import { MAX_INLINE_QUOTES, MAX_QUOTES } from "../quotes/model.js";
import { confirmedSendDisplayFor } from "./sent-display.js";
import {
  editingQueuedMessage, editingQueuedPanesForEdit, getPaneEditingQueuedMessage, hasQueuedActionBusyForThread,
  queuedActionBusy, queuedEditById, queuedEdits, setEditingQueuedMessage,
  setPaneEditingQueuedMessage, validQueuedMessageEdit
} from "./state.js";
import { backendConnected, privateInputScope, threadReadOnly } from "../session/capabilities.js";
import { activeInstanceId, conversationInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import { threadDeletionLocked } from "../sidebar/deletion-state.js";

const MAX_ORDINARY_IMAGES = 8;
const MAX_ORDINARY_FILES = 16;
const MAX_ORDINARY_SKILLS = 16;
const MAX_FALLBACK_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const SUPPORTED_FALLBACK_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const appliedWithdrawnKeys = new Set();

function canonicalFallbackImageMime(value) {
  const mime = String(value || "").toLowerCase().split(";", 1)[0].trim();
  return ({
    "image/jpg": "image/jpeg",
    "image/pjpeg": "image/jpeg",
    "image/jfif": "image/jpeg",
    "image/apng": "image/png",
    "image/x-png": "image/png"
  })[mime] || mime;
}

function rememberAppliedWithdrawnKey(key) {
  appliedWithdrawnKeys.add(key);
  if (appliedWithdrawnKeys.size > 128) {
    const oldest = appliedWithdrawnKeys.values().next().value;
    if (oldest !== undefined) appliedWithdrawnKeys.delete(oldest);
  }
}

function isFileAttachmentEntry(entry) {
  return isLocalInput(entry) || entry?.kind === "remote-file" || entry?.kind === "remote-folder";
}

function isImageAttachmentEntry(entry) {
  return entry?.kind === "inline" || entry?.kind === "staged-image" || entry?.kind === "remote";
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function dataUrlByteSize(dataUrl) {
  const comma = typeof dataUrl === "string" ? dataUrl.indexOf(",") : -1;
  if (comma < 0) return 0;
  const b64 = dataUrl.slice(comma + 1);
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

// 提取目标排队项之后的可见消息 ID 列表（作为旧服务或断网恢复的兜底锚点）。
function collectQueueInsertBeforeIds(thread, messageId) {
  const messages = Array.isArray(thread?.queuedMessages) ? thread.queuedMessages : [];
  const index = messages.findIndex(item => item?.id === messageId);
  if (index < 0) return null;
  const after = messages.slice(index + 1)
    .filter(item => item && typeof item.id === "string" && item.id)
    .map(item => item.id);
  const normalized = typeof normalizeQueueInsertBeforeIds === "function"
    ? normalizeQueueInsertBeforeIds(after)
    : (after.length ? after : null);
  return normalized;
}

// 合并普通草稿与新取回排队项的位置锚点：
// 过滤已取回的 removedId 与重复项；若具备本次最新队列快照，按当前队列靠前顺序排列，
// 确保连续取回多条或与已有普通草稿合并后，重发入队仍回到最靠前的原位。
function mergeQueueInsertBeforeIds(baseIds, incomingIds, { removedId = "", currentQueueIds = null } = {}) {
  const normalize = list => (typeof normalizeQueueInsertBeforeIds === "function"
    ? normalizeQueueInsertBeforeIds(list)
    : (Array.isArray(list) && list.length ? list.filter(id => typeof id === "string" && id) : null));
  const base = normalize(baseIds) || [];
  const incoming = normalize(incomingIds) || [];
  const combined = [];
  const seen = new Set();
  for (const id of [...base, ...incoming]) {
    if (!id || id === removedId || seen.has(id)) continue;
    seen.add(id);
    combined.push(id);
  }
  if (!combined.length) return null;
  if (Array.isArray(currentQueueIds) && currentQueueIds.length) {
    const rank = new Map();
    currentQueueIds.forEach((id, idx) => {
      if (typeof id === "string" && id && !rank.has(id)) rank.set(id, idx);
    });
    const inQueue = [];
    const remaining = [];
    for (const id of combined) {
      if (rank.has(id)) inQueue.push(id);
      else remaining.push(id);
    }
    inQueue.sort((a, b) => rank.get(a) - rank.get(b));
    return normalize([...inQueue, ...remaining]);
  }
  return normalize(combined);
}

// 优先从服务端 removeQueued(returnDraft: true) 返回的权威 draft 还原普通草稿（支持跨端重暂存大图/大文件/文件夹）。
export function buildDraftFromQueuedPayload(source, queueInsertBeforeIds = null) {
  if (!source || typeof source !== "object" || typeof source.prompt !== "string") return null;
  const input = queuedMessageInputDraft({ text: source.prompt, context: source });
  const images = (Array.isArray(source.images) ? source.images : [])
    .filter(image => image && typeof image === "object" && (image.staged || typeof image.dataUrl === "string"))
    .map(image => ({
      ...image,
      kind: image.staged ? "staged-image" : "inline"
    }));
  const files = (Array.isArray(source.files) ? source.files : [])
    .filter(file => isLocalInput(file))
    .map(file => ({ ...file }));
  const normalizedAnchors = typeof normalizeQueueInsertBeforeIds === "function"
    ? normalizeQueueInsertBeforeIds(queueInsertBeforeIds ?? source.queueInsertBeforeIds)
    : (Array.isArray(queueInsertBeforeIds ?? source.queueInsertBeforeIds)
      ? (queueInsertBeforeIds ?? source.queueInsertBeforeIds)
      : null);
  return {
    text: input.text || "",
    skills: Array.isArray(input.skills) ? input.skills.map(skill => ({ ...skill })) : [],
    fileMentions: Array.isArray(input.fileMentions) ? input.fileMentions.map(item => ({ ...item })) : [],
    inlineQuotes: Array.isArray(input.inlineQuotes) ? input.inlineQuotes.map(item => ({ ...item })) : [],
    quotes: Array.isArray(input.quotes) ? input.quotes.map(entry => ({ ...entry })) : [],
    attachments: [...images, ...files],
    ...(normalizedAnchors ? { queueInsertBeforeIds: normalizedAnchors } : {})
  };
}

// 兼容连接旧版后端（尚不支持 queuedWithdrawDraft）时，在移除队列前先由前端本地化图片与本设备暂存文件，绝不静默丢附件。
async function fallbackOrdinaryDraftFromMessage(message) {
  const notSubmittedError = msg => Object.assign(new Error(msg), { notSubmitted: true });
  const input = queuedMessageInputDraft(message);
  const rawAttachments = await attachmentsFromQueuedMessage(message);
  const attachments = [];
  for (const entry of rawAttachments) {
    if (isLocalInput(entry) || entry?.kind === "inline" || entry?.kind === "staged-image") {
      attachments.push({ ...entry });
      continue;
    }
    if (entry?.kind === "remote-file" || entry?.kind === "remote-folder") {
      if (entry.staged) {
        attachments.push({
          kind: entry.kind === "remote-folder" ? "folder" : "file",
          name: entry.name,
          size: Number.isSafeInteger(entry.size) ? entry.size : 0,
          staged: { ...entry.staged }
        });
        continue;
      }
      throw notSubmittedError("当前运行的服务版本暂不支持将该文件附件取回为普通草稿，请更新服务后重试");
    }
    if (entry?.kind === "remote") {
      if (typeof entry.url !== "string" || !entry.url) {
        throw notSubmittedError("原排队图片地址缺失，尚未取回，请刷新后重试");
      }
      if (entry.url.startsWith("data:image/")) {
        const size = dataUrlByteSize(entry.url);
        if (!size || size > MAX_FALLBACK_INLINE_IMAGE_BYTES) {
          throw notSubmittedError("原排队图片体积超过内联限制，请更新服务后重试");
        }
        const comma = entry.url.indexOf(",");
        const semi = entry.url.indexOf(";");
        const headerMime = semi > 5 && semi < comma ? entry.url.slice(5, semi) : "";
        const mime = canonicalFallbackImageMime(entry.mime || headerMime || "image/png");
        if (!SUPPORTED_FALLBACK_IMAGE_MIMES.has(mime)) {
          throw notSubmittedError("原排队图片格式不支持本地内联取回，请更新服务后重试");
        }
        attachments.push({ kind: "inline", name: entry.name || "image.png", mime, dataUrl: entry.url, size });
        continue;
      }
      const response = await fetch(entry.url, { credentials: "same-origin" });
      if (!response.ok) throw notSubmittedError("无法读取原排队图片，尚未取回，请刷新后重试");
      const buffer = await response.arrayBuffer();
      if (!buffer.byteLength || buffer.byteLength > MAX_FALLBACK_INLINE_IMAGE_BYTES) {
        throw notSubmittedError("原排队图片体积超过内联限制，请更新服务后重试");
      }
      const mime = canonicalFallbackImageMime(entry.mime || response.headers.get("content-type") || "");
      if (!SUPPORTED_FALLBACK_IMAGE_MIMES.has(mime)) {
        throw notSubmittedError("原排队图片格式不支持本地内联取回，请更新服务后重试");
      }
      const dataUrl = `data:${mime};base64,${bytesToBase64(new Uint8Array(buffer))}`;
      attachments.push({
        kind: "inline",
        name: entry.name || "image.png",
        mime,
        dataUrl,
        size: buffer.byteLength
      });
    }
  }
  return {
    text: input.text || "",
    skills: Array.isArray(input.skills) ? input.skills.map(skill => ({ ...skill })) : [],
    fileMentions: Array.isArray(input.fileMentions) ? input.fileMentions.map(item => ({ ...item })) : [],
    inlineQuotes: Array.isArray(input.inlineQuotes) ? input.inlineQuotes.map(item => ({ ...item })) : [],
    quotes: Array.isArray(input.quotes) ? input.quotes.map(entry => ({ ...entry })) : [],
    attachments
  };
}

function quoteIdentityKey(quote) {
  if (!quote || typeof quote !== "object") return "";
  if (typeof quote.id === "string" && quote.id) return `id:${quote.id}`;
  return JSON.stringify([quote.kind || "", quote.source || "", quote.path || "", quote.text || "", quote.startLine ?? null, quote.endLine ?? null]);
}

function mergeQuoteLists(baseQuotes = [], incomingQuotes = []) {
  const result = [];
  const seen = new Set();
  for (const list of [baseQuotes, incomingQuotes]) {
    for (const quote of Array.isArray(list) ? list : []) {
      if (!quote || quote.placement === "inline") continue;
      const key = quoteIdentityKey(quote);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      result.push({ ...quote });
    }
  }
  return result;
}

// 合并前检查普通草稿上限（图片、文件、引用、文件提及、Skill 与目标模式引用互斥），超限时先阻断、绝不删原队列项。
function validateMergeBeforeWithdraw(base, incomingMeta) {
  if (!base || inputDraftEmpty(base)) return "";
  const baseAtt = Array.isArray(base.attachments) ? base.attachments : [];
  const baseImages = baseAtt.filter(isImageAttachmentEntry).length;
  const baseFiles = baseAtt.filter(isFileAttachmentEntry).length;
  if (baseImages + incomingMeta.imageCount > MAX_ORDINARY_IMAGES) {
    return `当前草稿与待取回消息的图片总数超过 ${MAX_ORDINARY_IMAGES} 张上限，请先调整草稿后再取回`;
  }
  if (baseFiles + incomingMeta.fileCount > MAX_ORDINARY_FILES) {
    return `当前草稿与待取回消息的文件总数超过 ${MAX_ORDINARY_FILES} 个上限，请先调整草稿后再取回`;
  }
  const mergedQuotes = mergeQuoteLists(base.quotes || [], incomingMeta.quotes || []);
  if (mergedQuotes.length > MAX_QUOTES) {
    return `当前草稿与待取回消息的引用数量超过 ${MAX_QUOTES} 处上限，请先调整草稿后再取回`;
  }
  if ((base.inlineQuotes || []).length + incomingMeta.inlineQuoteCount > MAX_INLINE_QUOTES) {
    return `当前草稿与待取回消息的行内引用数量超过 ${MAX_INLINE_QUOTES} 处上限，请先调整草稿后再取回`;
  }
  if ((base.fileMentions || []).length + incomingMeta.fileMentionCount > MAX_FILE_MENTIONS) {
    return `当前草稿与待取回消息的文件提及数量超过 ${MAX_FILE_MENTIONS} 处上限，请先调整草稿后再取回`;
  }
  if ((base.skills || []).length + incomingMeta.skillCount > MAX_ORDINARY_SKILLS) {
    return `当前草稿与待取回消息的 Skill 数量超过 ${MAX_ORDINARY_SKILLS} 项上限，请先调整草稿后再取回`;
  }
  if (base.goalMode && (mergedQuotes.length > 0 || incomingMeta.inlineQuoteCount > 0)) {
    return "当前草稿已开启目标模式，不支持合并带引用的排队消息，请先关闭目标模式后再取回";
  }
  return "";
}

function reindexedInlineGroups({ skills = [], fileMentions = [], inlineQuotes = [] }, offsetShift, maxTextLen, startOrder = 0) {
  const outSkills = (Array.isArray(skills) ? skills : []).map(item => ({ ...item }));
  const outFiles = (Array.isArray(fileMentions) ? fileMentions : []).map(item => ({ ...item }));
  const outQuotes = (Array.isArray(inlineQuotes) ? inlineQuotes : []).map(item => ({ ...item }));
  const entries = [];
  const pushGroup = (list, kindOrder) => {
    for (let index = 0; index < list.length; index++) {
      const item = list[index];
      const rawOffset = Number.isFinite(item?._offset) ? item._offset : 0;
      item._offset = Math.min(maxTextLen, Math.max(0, rawOffset + offsetShift));
      entries.push({
        item,
        kindOrder,
        index,
        offset: item._offset,
        order: Number.isSafeInteger(item?._order) && item._order >= 0 ? item._order : null
      });
    }
  };
  pushGroup(outSkills, 0);
  pushGroup(outFiles, 1);
  pushGroup(outQuotes, 2);
  // 与 prosemirror-prompt.js 一致：同偏移下有 _order 的按 _order，缺失 _order 的按 kindOrder，
  // 重编为连续 _order，避免合并后部分项无 _order 导致前后草稿内联顺序翻转。
  entries.sort((a, b) => {
    if (a.offset !== b.offset) return a.offset - b.offset;
    if (a.order != null && b.order != null) {
      if (a.order !== b.order) return a.order - b.order;
    } else if (a.kindOrder !== b.kindOrder) {
      return a.kindOrder - b.kindOrder;
    }
    if (a.kindOrder !== b.kindOrder) return a.kindOrder - b.kindOrder;
    return a.index - b.index;
  });
  for (let i = 0; i < entries.length; i++) {
    entries[i].item._order = Math.min(100_000, startOrder + i);
  }
  return {
    skills: outSkills,
    fileMentions: outFiles,
    inlineQuotes: outQuotes,
    nextOrder: startOrder + entries.length
  };
}

// 将取回的排队内容合并进当前会话普通草稿：空草稿直接填入；已有普通草稿时安全换行拼接并保留原草稿设置，绝不覆盖丢稿。
export function mergeOrdinaryDrafts(base, incoming, { removedId = "", currentQueueIds = null } = {}) {
  const incomingAnchors = mergeQueueInsertBeforeIds(null, incoming?.queueInsertBeforeIds, {
    removedId,
    currentQueueIds
  });
  const safeIncoming = {
    text: String(incoming?.text || ""),
    skills: Array.isArray(incoming?.skills) ? incoming.skills.map(s => ({ ...s })) : [],
    fileMentions: Array.isArray(incoming?.fileMentions) ? incoming.fileMentions.map(f => ({ ...f })) : [],
    inlineQuotes: Array.isArray(incoming?.inlineQuotes) ? incoming.inlineQuotes.map(q => ({ ...q })) : [],
    quotes: Array.isArray(incoming?.quotes) ? incoming.quotes.map(q => ({ ...q })) : [],
    attachments: Array.isArray(incoming?.attachments) ? incoming.attachments.map(a => ({ ...a })) : [],
    ...(incomingAnchors ? { queueInsertBeforeIds: incomingAnchors } : {})
  };
  if (!base || inputDraftEmpty(base)) {
    return {
      text: safeIncoming.text,
      skills: safeIncoming.skills,
      fileMentions: safeIncoming.fileMentions,
      inlineQuotes: safeIncoming.inlineQuotes,
      attachments: safeIncoming.attachments,
      quotes: safeIncoming.quotes,
      goalMode: null,
      scheduledAtMs: null,
      ...(safeIncoming.queueInsertBeforeIds ? { queueInsertBeforeIds: safeIncoming.queueInsertBeforeIds } : {})
    };
  }
  const baseText = String(base.text || "");
  const incText = safeIncoming.text;
  const baseSkills = Array.isArray(base.skills) ? base.skills : [];
  const baseFileMentions = Array.isArray(base.fileMentions) ? base.fileMentions : [];
  const baseInlineQuotes = Array.isArray(base.inlineQuotes) ? base.inlineQuotes : [];
  const baseHasAtoms = Boolean(baseSkills.length || baseFileMentions.length || baseInlineQuotes.length);
  const incHasAtoms = Boolean(safeIncoming.skills.length || safeIncoming.fileMentions.length || safeIncoming.inlineQuotes.length);
  const baseHasInline = Boolean(baseText || baseHasAtoms);
  const incHasInline = Boolean(incText || incHasAtoms);
  const hasScheduled = Number.isSafeInteger(base.scheduledAtMs) && base.scheduledAtMs > 0 && !base.goalMode;
  // 定时标签在空输入框中自带 1 个占位前导空格；合并时保留该首空格而不插入多余空行，否则补回缺失首空格。
  const scheduledSpaceOnly = hasScheduled && baseText === " " && !baseHasAtoms;
  const scheduledEmptyNeedsSpace = hasScheduled && baseText === "" && !baseHasAtoms && incHasInline
    && !(incText.startsWith(" ")
      && !safeIncoming.skills.some(item => (item?._offset || 0) === 0)
      && !safeIncoming.fileMentions.some(item => (item?._offset || 0) === 0)
      && !safeIncoming.inlineQuotes.some(item => (item?._offset || 0) === 0));
  let text = "";
  let shift = 0;
  if (scheduledSpaceOnly || scheduledEmptyNeedsSpace) {
    text = ` ${incText}`;
    shift = 1;
  } else {
    const separator = baseHasInline && incHasInline ? "\n" : "";
    shift = baseText.length + separator.length;
    text = `${baseText}${separator}${incText}`;
  }
  const baseGroups = reindexedInlineGroups({
    skills: baseSkills,
    fileMentions: baseFileMentions,
    inlineQuotes: baseInlineQuotes
  }, 0, text.length, 0);
  const incGroups = reindexedInlineGroups(safeIncoming, shift, text.length, baseGroups.nextOrder);
  const mergedQueueInsertBeforeIds = mergeQueueInsertBeforeIds(
    base.queueInsertBeforeIds,
    safeIncoming.queueInsertBeforeIds,
    { removedId, currentQueueIds }
  );
  return {
    text,
    skills: [...baseGroups.skills, ...incGroups.skills].slice(0, MAX_ORDINARY_SKILLS),
    fileMentions: [...baseGroups.fileMentions, ...incGroups.fileMentions].slice(0, MAX_FILE_MENTIONS),
    inlineQuotes: [...baseGroups.inlineQuotes, ...incGroups.inlineQuotes].slice(0, MAX_INLINE_QUOTES),
    attachments: [...(Array.isArray(base.attachments) ? base.attachments.map(a => ({ ...a })) : []), ...safeIncoming.attachments],
    quotes: mergeQuoteLists(base.quotes || [], safeIncoming.quotes).slice(0, MAX_QUOTES),
    goalMode: base.goalMode || null,
    scheduledAtMs: Number.isSafeInteger(base.scheduledAtMs) && base.scheduledAtMs > 0 ? base.scheduledAtMs : null,
    ...(base.scheduledMessage ? { scheduledMessage: { ...base.scheduledMessage } } : {}),
    ...(mergedQueueInsertBeforeIds ? { queueInsertBeforeIds: mergedQueueInsertBeforeIds } : {}),
    ...(base.permissionMode ? { permissionMode: base.permissionMode } : {})
  };
}

function applyRemovedQueueSnapshot(threadId, result, { pane = null, readVersion = 0 } = {}) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const targets = [];
  if (isSide && pane && !pane.disposed) targets.push(pane);
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane && !targets.includes(mainPane) && mainPane.threadId === threadId) targets.push(mainPane);
  if (typeof getConversationPanesForThread === "function") {
    for (const candidate of getConversationPanesForThread(threadId)) {
      if (candidate && !candidate.disposed && !targets.includes(candidate)) targets.push(candidate);
    }
  }
  for (const target of targets) {
    if (Array.isArray(result?.queuedMessages)) {
      target.applyQueueSnapshot?.(result.queuedMessages, result?.queuedEdits, result, {
        authoritative: true,
        readVersion: target === pane || (!isSide && target === mainPane) ? readVersion : (target.state?.queueVersion ?? 0),
        threadId
      });
    } else {
      void target.reloadQueue?.().catch(() => {});
    }
  }
}

// 将已原子移除的排队消息写入目标会话的普通草稿，并刷新所有展示该会话的面板（供即时返回与断网恢复延迟回执共用）。
export function applyWithdrawnQueuedMessageDraft(threadId, result, {
  pane = null, fallbackDraft = null, interactive = true, readVersion = 0
} = {}) {
  if (!threadId) return false;
  const scope = privateInputScope(session) || "";
  const messageId = typeof result?.messageId === "string" ? result.messageId : "";
  const dedupKey = messageId ? `${scope}|${threadId}|${messageId}` : "";
  if (dedupKey && appliedWithdrawnKeys.has(dedupKey)) return false;
  const hasAuthoritativeAnchors = Boolean(
    result?.draft && (
      session?.capabilities?.queueInsertAnchor === true
      || Object.hasOwn(result, "queueInsertBeforeIds")
      || Object.hasOwn(result.draft, "queueInsertBeforeIds")
    )
  );
  const authoritativeAnchors = result?.queueInsertBeforeIds ?? result?.draft?.queueInsertBeforeIds ?? null;
  const incomingBase = buildDraftFromQueuedPayload(result?.draft, authoritativeAnchors) || fallbackDraft;
  if (!incomingBase) return false;
  if (dedupKey) rememberAppliedWithdrawnKey(dedupKey);

  applyRemovedQueueSnapshot(threadId, result, { pane, readVersion });

  const isSide = Boolean(pane && !pane.primaryMain);
  const mainState = readMainSessionState();
  const mainShowsThread = !mainState.creating && mainState.selectedId === threadId && Boolean(getMainPaneRef("prompt"));
  const sideShowsThread = isSide && !pane.disposed && pane.threadId === threadId && Boolean(pane.composer?.refs?.prompt);
  const sidePanes = typeof getConversationPanesForThread === "function"
    ? getConversationPanesForThread(threadId).filter(candidate => candidate && !candidate.primaryMain && !candidate.disposed)
    : (isSide && pane && !pane.disposed ? [pane] : []);
  if (isSide && pane && !pane.disposed && !sidePanes.includes(pane)) sidePanes.push(pane);
  const liveSidePane = sideShowsThread
    ? pane
    : sidePanes.find(candidate => candidate.threadId === threadId && Boolean(candidate.composer?.refs?.prompt)) || null;
  const base = sideShowsThread
    ? pane.composer.draftSnapshot?.()
    : mainShowsThread
      ? snapshotDraft()
      : liveSidePane
        ? liveSidePane.composer.draftSnapshot?.()
        : storedDraft(threadId);
  // 优先读取经 applyRemovedQueueSnapshot 版本仲裁后的存活面板队列顺序，
  // 避免断网延迟回执中的过期 queuedMessages 倒排本地最新队列锚点。
  const liveThreadForQueue = sideShowsThread && pane.state?.thread?.id === threadId
    ? pane.state.thread
    : mainState.thread?.id === threadId
      ? mainState.thread
      : liveSidePane?.state?.thread?.id === threadId
        ? liveSidePane.state.thread
        : null;
  const currentQueueIds = Array.isArray(liveThreadForQueue?.queuedMessages)
    ? liveThreadForQueue.queuedMessages.map(item => item?.id).filter(Boolean)
    : (Array.isArray(result?.queuedMessages)
      ? result.queuedMessages.map(item => item?.id).filter(Boolean)
      : null);
  // 服务端已权威返回 draft 且具备/显式声明锚点时，严格仅采纳服务端结果（队尾为空即无锚点），绝不穿透旧 fallbackDraft。
  const rawIncomingAnchors = hasAuthoritativeAnchors
    ? authoritativeAnchors
    : (authoritativeAnchors ?? incomingBase.queueInsertBeforeIds ?? fallbackDraft?.queueInsertBeforeIds ?? null);
  const resolvedAnchors = mergeQueueInsertBeforeIds(null, rawIncomingAnchors, {
    removedId: messageId,
    currentQueueIds
  });
  const { queueInsertBeforeIds: _discardedAnchor, ...incomingWithoutAnchor } = incomingBase;
  const incoming = resolvedAnchors
    ? { ...incomingWithoutAnchor, queueInsertBeforeIds: resolvedAnchors }
    : incomingWithoutAnchor;
  const merged = mergeOrdinaryDrafts(base, incoming, { removedId: messageId, currentQueueIds });
  storeDraft(threadId, merged);

  if (mainShowsThread) {
    restoreDraft(threadId);
    updateComposer();
    if (!isSide) {
      const promptEl = getMainPaneRef("prompt");
      if (promptEl) {
        // 直接交互取回按 user-edit 聚焦并定位末尾；延迟回执结案按 passive-restore 避免打断审批/问答填写。
        if (interactive) {
          focusPromptEditor(promptEl, { intent: "user-edit", selectEnd: true });
          if (typeof resizeComposerInput === "function") resizeComposerInput({ followEnd: true });
        } else {
          focusPromptEditor(promptEl, { intent: "passive-restore" });
        }
      }
    }
  }
  for (const sidePane of sidePanes) {
    sidePane.composer?.restoreDraft?.(threadId);
    sidePane.composer?.updateComposer?.();
    if (interactive && sidePane === pane) {
      const promptEl = sidePane.composer?.refs?.prompt;
      if (promptEl) {
        focusPromptEditor(promptEl, { intent: "user-edit", selectEnd: true });
        resizeEditorInput(promptEl, { followEnd: true });
      }
    }
  }
  return true;
}

// 用户要求（2026-12-09）：不再存在服务端排队编辑事务，也不再跨端自动把未提交排队编辑拉回输入框。
export function restoreUnfinishedQueuedMessageEdit() {
  return false;
}

// 用户要求（2026-12-09）：点击排队消息“编辑消息”或空输入框按 ↑，直接将排队消息从队列取出并写入当前端普通草稿，
// 不设任何编辑态限制，用户改完或切模型/权限后直接走普通发送（空闲直发、执行中继续排队）。
export async function beginQueuedMessageEdit(threadId, message, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const messageId = message?.id;
  const activeThreadId = () => (isSide ? (pane.threadId || "") : readMainSessionState().selectedId);
  const activeThread = () => (isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread);
  const activeReceipt = () => (isSide
    ? (threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    : pending);
  const isPaneBusy = () => (isSide
    ? Boolean(pane.composer?.state?.sending || (threadId && typeof receiptActivityForThread === "function" && receiptActivityForThread(threadId)?.busy))
    : getBusy());
  const isPaneStopping = () => (isSide
    ? Boolean(pane.composer?.state?.stopping || (threadId && typeof receiptActivityForThread === "function" && receiptActivityForThread(threadId)?.stopping))
    : getStopping());
  const activeEditingMsg = () => (isSide ? null : editingMessage);
  const promptEl = () => (isSide ? pane.composer?.refs?.prompt : getMainPaneRef("prompt"));
  const att = () => (isSide ? pane.composer?.attachments : getMainPaneAttachments());
  const refreshPane = () => {
    if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
    else updateComposer();
  };
  const threadQueuedBusy = () => (typeof hasQueuedActionBusyForThread === "function"
    ? hasQueuedActionBusyForThread(threadId)
    : queuedActionBusy.size > 0);
  const paneOnline = () => (isSide && typeof backendConnected === "function" ? backendConnected(activeThread() || threadId) : getConnected());
  const instanceId = isSide
    ? (conversationInstanceId(activeThread()) || activeInstanceId())
    : (typeof activeInstanceId === "function" ? activeInstanceId() : "");

  if (!threadId || !messageId || activeThreadId() !== threadId || activeThread()?.id !== threadId
      || message.action === "compact" || message.remoteDeliveryState === "accepted"
      || confirmedSendDisplayFor(message, threadId)
      || (message.submission?.status && message.submission.status !== "queued")
      || threadReadOnly(threadId) || !paneOnline() || isPaneBusy() || isPaneStopping() || activeReceipt()
      || threadQueuedBusy() || att()?.isLoading?.() === true
      || (typeof threadDeletionLocked === "function" && threadDeletionLocked(threadId))
      || (typeof sessionInstanceEnabled === "function" && instanceId && !sessionInstanceEnabled(instanceId))) return false;
  if (activeEditingMsg()) {
    focusPromptEditor(promptEl(), { intent: "user-edit" });
    return false;
  }

  const currentDraft = isSide ? pane.composer?.draftSnapshot?.() : snapshotDraft();
  const previewInput = queuedMessageInputDraft(message);
  const previewImageCount = Math.max(
    Array.isArray(message?.context?.imageAttachments) ? message.context.imageAttachments.length : 0,
    Array.isArray(message?.remoteImages) ? message.remoteImages.length : 0
  );
  const previewFileCount = Array.isArray(message?.context?.fileAttachments) ? message.context.fileAttachments.length : 0;
  // 仅统计顶部引用（排除行内短引用），避免 queueMessageQuotes 将 inlineQuotes 误计入顶部 MAX_QUOTES 上限。
  const previewQuotes = previewInput.quotes.length
    ? previewInput.quotes
    : (Array.isArray(message?.quotes) ? message.quotes.filter(q => q && q.placement !== "inline") : []);
  const mergeBlocked = validateMergeBeforeWithdraw(currentDraft, {
    imageCount: previewImageCount,
    fileCount: previewFileCount,
    quotes: previewQuotes,
    inlineQuoteCount: (previewInput.inlineQuotes || []).length,
    fileMentionCount: (previewInput.fileMentions || []).length,
    skillCount: (previewInput.skills || []).length
  });
  if (mergeBlocked) {
    notice(mergeBlocked, true);
    return false;
  }

  const version = isSide ? pane.bindingEpoch : readMainSessionState().selectionVersion;
  const deviceId = session?.device?.id;
  const generation = typeof recoveryGeneration !== "undefined" ? recoveryGeneration : null;
  const key = `${threadId}:${messageId}`;
  const readVersion = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
  const payload = {
    threadId,
    messageId,
    returnDraft: true,
    ...(typeof message.clientUserMessageId === "string" ? { expectedClientUserMessageId: message.clientUserMessageId } : {}),
    ...(Number.isFinite(message.createdAt) ? { expectedCreatedAt: message.createdAt } : {})
  };
  const owner = captureReceiptOwner(payload);
  queuedActionBusy.add(key);
  const finishActivity = beginReceiptActivity(payload);
  closePopup();
  if (isSide) pane.composer?.closeMenus?.();
  else closeComposerMenus();
  refreshPane();

  let fallbackDraft = null;
  try {
    // 若后端已声明 queuedWithdrawDraft，由服务端原子重暂存并返回权威 draft；连接旧服务时先前端兜底拉取附件再移除。
    if (session?.capabilities?.queuedWithdrawDraft !== true) {
      fallbackDraft = await fallbackOrdinaryDraftFromMessage(message);
    }
    // 此处已由上方 beginReceiptActivity(payload) 持有当前线程写活动锁，禁止再读聚合态 isPaneBusy()（会 100% 命中自身锁而静默返回）；
    // 仅检查外部并发写活动（hasOtherBusy）与面板发送态、停止态、回执、删除锁及实例可用性。
    const hasOtherBusy = Boolean(
      (isSide
        ? pane.composer?.state?.sending
        : (typeof readMainComposerState === "function" && readMainComposerState()?.sending === true))
      || finishActivity?.hasOtherBusy?.() === true
    );
    const currentVersion = isSide ? pane.bindingEpoch : readMainSessionState().selectionVersion;
    if ((isSide && pane.disposed) || currentVersion !== version || activeThreadId() !== threadId || activeThread()?.id !== threadId
        || session?.device?.id !== deviceId
        || (generation !== null && typeof recoveryGeneration !== "undefined" && recoveryGeneration !== generation)
        || activeEditingMsg() || hasOtherBusy || isPaneStopping() || activeReceipt()
        || (typeof threadDeletionLocked === "function" && threadDeletionLocked(threadId))
        || (typeof sessionInstanceEnabled === "function" && instanceId && !sessionInstanceEnabled(instanceId))
        || !paneOnline() || threadReadOnly(threadId)) return false;

    const fallbackQueueInsertBeforeIds = collectQueueInsertBeforeIds(activeThread(), messageId);
    const recoveryFallback = fallbackDraft
      ? {
          ...fallbackDraft,
          ...(fallbackQueueInsertBeforeIds ? { queueInsertBeforeIds: fallbackQueueInsertBeforeIds } : {})
        }
      : {
          text: previewInput.text || "",
          skills: previewInput.skills || [],
          fileMentions: previewInput.fileMentions || [],
          inlineQuotes: previewInput.inlineQuotes || [],
          quotes: previewInput.quotes || [],
          attachments: [],
          ...(fallbackQueueInsertBeforeIds ? { queueInsertBeforeIds: fallbackQueueInsertBeforeIds } : {})
        };
    const result = await mutate("removeQueued", payload, { reliable: true, recoveryDraft: recoveryFallback });
    if (session?.device?.id !== deviceId
        || (generation !== null && typeof recoveryGeneration !== "undefined" && recoveryGeneration !== generation)) return false;
    const applied = applyWithdrawnQueuedMessageDraft(threadId, { ...result, messageId }, {
      pane: isSide ? pane : null,
      fallbackDraft: recoveryFallback,
      interactive: true,
      readVersion
    });
    return applied;
  } catch (error) {
    reportMutationError(error, owner);
    if (!error?.notSubmitted && error?.code !== 401 && paneOnline()
        && !receiptForPayload(payload) && activeThreadId() === threadId) {
      const targetPane = isSide ? pane : (typeof getMainConversationPane === "function" ? getMainConversationPane() : null);
      void targetPane?.reloadQueue?.().catch(() => {});
    }
    return false;
  } finally {
    queuedActionBusy.delete(key);
    finishActivity();
    refreshPane();
  }
}

// 保留安全清理入口，供历史残余状态或删除会话逻辑清理内存引用。
export function finishQueuedMessageEdit(edit) {
  if (!edit) return;
  const head = queuedEdits.get(edit.threadId);
  const isHead = head === edit;
  let parent = null;
  if (!isHead && head) {
    let cursor = head, steps = 0;
    while (cursor?.previousEdit && steps++ < 32) {
      if (cursor.previousEdit === edit) { parent = cursor; break; }
      cursor = cursor.previousEdit;
    }
  }
  const previous = typeof validQueuedMessageEdit === "function"
    && validQueuedMessageEdit(edit.previousEdit)
    && edit.previousEdit.threadId === edit.threadId
    ? edit.previousEdit : null;
  if (isHead) {
    if (previous) queuedEdits.set(edit.threadId, previous);
    else queuedEdits.delete(edit.threadId);
  } else if (parent) {
    parent.previousEdit = previous;
  }
  if (typeof cancelPromptOptimizationForScope === "function" && typeof promptOptimizationScopeKey === "function") {
    cancelPromptOptimizationForScope(promptOptimizationScopeKey(privateInputScope(session), edit.threadId, edit.editId));
  }
  const sidePanes = typeof editingQueuedPanesForEdit === "function" ? editingQueuedPanesForEdit(edit) : [];
  if (typeof persistQueuedEditDraft === "function") void persistQueuedEditDraft(edit, true).catch(() => {});
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  mainPane?.removeQueuedEditFromState?.(edit.threadId, edit.editId);
  if (typeof getConversationPanesForThread === "function") {
    for (const candidate of getConversationPanesForThread(edit.threadId)) {
      if (candidate !== mainPane) candidate.removeQueuedEditFromState?.(edit.threadId, edit.editId);
    }
  }
  persistQueuedEdits(false, edit.threadId);
  if (editingQueuedMessage === edit) {
    setEditingQueuedMessage(null);
    if (readMainSessionState().selectedId === edit.threadId && getMainPaneRef("prompt")) {
      restoreDraft(edit.threadId);
      if (edit.modelChoiceVersion == null || edit.modelChoiceVersion === readMainComposerState().modelChoiceVersion) {
        setSelectedModel(edit.model || "");
        setSelectedEffort(edit.effort || "");
      }
      updateComposer();
    }
  }
  for (const sidePane of sidePanes) {
    setPaneEditingQueuedMessage(sidePane, null);
    if (sidePane.threadId === edit.threadId && sidePane.composer?.refs?.prompt) {
      sidePane.composer.restoreDraft?.(edit.threadId);
      if (edit.modelChoiceVersion == null || edit.modelChoiceVersion === sidePane.composer.state.modelChoiceVersion) {
        sidePane.composer.state.selectedModel = edit.model || "";
        sidePane.composer.state.selectedEffort = edit.effort || "";
      }
      sidePane.composer.updateComposer?.();
    }
  }
}

export function completeQueuedEditAction(_action, payload) {
  const edit = typeof queuedEditById === "function"
    ? queuedEditById(payload?.threadId, payload?.editId)
    : queuedEdits.get(payload?.threadId);
  if (edit) finishQueuedMessageEdit(edit);
}

// 已取消受限排队编辑态，发送均走普通发送流程。
export async function submitQueuedMessageEdit() {
  return false;
}

// 取回后的消息即为普通草稿，Ctrl+Z 遵循普通编辑区撤销历史，不再自动回插队列。
export async function undoQueuedMessageEdit() {
  return false;
}

// 空输入框按上方向键 ↑ 快捷将最后一条可编辑的普通排队消息取回为普通草稿。
export function maybeEditLastQueuedMessageFromKeydown(pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const threadId = isSide ? (pane.threadId || "") : readMainSessionState().selectedId;
  const thread = isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread;
  const creating = isSide ? false : readMainSessionState().creating;
  const activeEdit = isSide && typeof getPaneEditingQueuedMessage === "function"
    ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage;
  const activeReceipt = isSide
    ? (threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    : pending;
  const activity = isSide && threadId && typeof receiptActivityForThread === "function" ? receiptActivityForThread(threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : getBusy();
  const isStopping = isSide ? Boolean(pane.composer?.state?.stopping || activity?.stopping) : getStopping();
  const activeEditingMsg = isSide ? null : editingMessage;
  const promptNode = isSide ? pane.composer?.refs?.prompt : getMainPaneRef("prompt");
  const att = isSide ? pane.composer?.attachments : getMainPaneAttachments();
  const instanceId = isSide
    ? (conversationInstanceId(thread) || activeInstanceId())
    : (typeof activeInstanceId === "function" ? activeInstanceId() : "");
  const paneOnline = isSide && typeof backendConnected === "function" ? backendConnected(thread || threadId) : getConnected();
  if (creating || !threadId || thread?.id !== threadId || !paneOnline || threadReadOnly(threadId)
      || isBusy || isStopping || activeReceipt || activeEditingMsg || activeEdit
      || (typeof hasQueuedActionBusyForThread === "function" ? hasQueuedActionBusyForThread(threadId) : queuedActionBusy.size > 0)
      || promptNode?.disabled
      || att?.isLoading?.() === true
      || (typeof threadDeletionLocked === "function" && threadDeletionLocked(threadId))
      || (typeof sessionInstanceEnabled === "function" && instanceId && !sessionInstanceEnabled(instanceId))) return false;
  if (thread.backend === "claude" && thread.capabilities?.remoteQueue !== true) return false;
  const currentDraft = isSide ? pane.composer?.draftSnapshot?.() : snapshotDraft();
  if (!inputDraftEmpty(currentDraft)) return false;
  const messages = Array.isArray(thread.queuedMessages) ? thread.queuedMessages : [];
  for (let index = messages.length - 1; index >= 0; --index) {
    const message = messages[index];
    if (!message || !message.id || message.action === "compact" || message.remoteDeliveryState === "accepted"
        || confirmedSendDisplayFor(message, threadId)
        || (message.submission?.status && message.submission.status !== "queued")) continue;
    void beginQueuedMessageEdit(threadId, message, pane);
    return true;
  }
  return false;
}
