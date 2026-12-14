// 输入草稿存储：草稿与失败输入记录的读写、小型输入恢复记录、排队编辑草稿的保存；恢复与清除流程在 draft-restore.js。

import { isCommandSkillPath } from "../../skill-path.js";
import { permissionModeKnown } from "../../permissions.js";
import { recoveryStorageMessage } from "../../recovery-store.js";
import { $ } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import { getMainPaneAttachments, getMainPaneComposer, getMainPaneRef, readMainComposerState, readMainSessionState } from "../../core/pane-registry.js";
import { session } from "../../core/state.js";
import { recoveryStore } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { creationBackend, creationInstanceId, creationProject } from "./creation-state.js";
import { MAX_FILE_MENTIONS, normalizeFileMentionEntry, sameFileMentionsList, validFileMentionSelection } from "./file-mentions.js";
import { draftPermissionBackends, draftPermissionChoices } from "./options-state.js";
import { sameSkills, serializeComposerPromptParts, syncSelectedSkillsFromPrompt } from "./prompt-editor.js";
import { cancelPromptOptimizationForScope, promptOptimizationScopeKey } from "./prompt-optimization-state.js";
import { validSkillSelection } from "../conversation/pending-state.js";
import { goalComposerAction, setSelectedGoal } from "../goal/state.js";
import { editingQueuedMessage, getPaneEditingQueuedMessage, queuedEdits, sanitizeQueuedEdit } from "../queue/state.js";
import { MAX_INLINE_QUOTES, normalizeInlineQuoteEntry, sameInlineQuotesList, sameQuotesList, serializeQuotesPayload } from "../quotes/model.js";
import { privateInputScope } from "../session/capabilities.js";
import { threadEphemeralState } from "../session/thread-cache.js";
import { threadDeleted } from "../sidebar/deletion-state.js";

export const drafts = new Map();
export const skillDrafts = new Map();
export const fileMentionDrafts = new Map();
export const inlineQuoteDrafts = new Map();
export const attachmentDrafts = new Map();
export const quoteDrafts = new Map();
export const goalDrafts = new Map();
export const scheduledAtDrafts = new Map();
export const scheduledMessageDrafts = new Map();
// 用户要求（2026-12-10）：排队消息取回为普通草稿时记录原队列位置锚点（后续消息 ID 列表），
// 仅在草稿保持可见内容且发送重新入队时用于插回原位，清空草稿后自动清除，不影响其他功能。
export const queueAnchorDrafts = new Map();
const MAX_QUEUE_INSERT_BEFORE_IDS = 100;
export function normalizeQueueInsertBeforeIds(value) {
  if (!Array.isArray(value) || !value.length) return null;
  const out = [];
  const seen = new Set();
  for (const entry of value) {
    if (typeof entry !== "string" || !entry || entry.length > 128 || /[\u0000-\u001f\u007f]/.test(entry)) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
    if (out.length >= MAX_QUEUE_INSERT_BEFORE_IDS) break;
  }
  return out.length ? out : null;
}
export function sameQueueInsertBeforeIds(left, right) {
  const a = normalizeQueueInsertBeforeIds(left);
  const b = normalizeQueueInsertBeforeIds(right);
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((id, index) => id === b[index]);
}
export const draftWrites = new Map(),
  failedInputRecoveries = new Map();
export let recoveryScope = null,
  recoveryGeneration = 0,
  draftStorageError = "";
export function setRecoveryGeneration(value) {
  return (recoveryGeneration = value);
}
export function setRecoveryScope(value) {
  return (recoveryScope = value);
}
export const submittedDrafts = new WeakMap();
export const NEW_DRAFT_KEY = "$new";
export function isNewDraftKey(key) {
  return key === NEW_DRAFT_KEY || (typeof key === "string" && key.startsWith("$new:"));
}
export function newDraftKey(_projectId, _backend = "codex", _instanceId = "") {
  // 用户要求对齐 Codex App（方案 B）：新建会话使用全局单一草稿槽位 `$new`，
  // 切换项目或切换会话实例时不再按 (实例, 项目) 拆分隔离草稿导致已填写正文与附件消失。
  return NEW_DRAFT_KEY;
}
export function validInlineQuoteSelection(value) {
  if (value == null) return true;
  if (!Array.isArray(value) || value.length > MAX_INLINE_QUOTES) return false;
  return value.every(entry => Boolean(normalizeInlineQuoteEntry(entry)));
}
export function snapshotDraft() {
  const composer = getMainPaneComposer();
  if (composer && typeof composer.draftSnapshot === "function") return composer.draftSnapshot();
  syncSelectedSkillsFromPrompt();
  const promptEl = getMainPaneRef("prompt");
  const att = getMainPaneAttachments();
  const composerState = readMainComposerState();
  const text = promptEl?.value || "";
  const skills = composerState.selectedSkills.map(skill => ({ ...skill }));
  const fileMentions = (composerState.selectedFileMentions || []).map(item => ({ ...item }));
  const inlineQuotes = (composerState.selectedInlineQuotes || []).map(item => ({ ...item }));
  const attachments = att?.snapshot?.() || [];
  const quotes = (composerState.quotedReferences || []).map(entry => ({ ...entry }));
  const goalMode = composerState.selectedGoal;
  const scheduledAtMs = composerState.selectedScheduledAt;
  const hasVisibleContent = Boolean(
    text ||
      skills.length ||
      fileMentions.length ||
      inlineQuotes.length ||
      attachments.length ||
      quotes.length ||
      goalMode ||
      (Number.isSafeInteger(scheduledAtMs) && scheduledAtMs > 0),
  );
  return {
    text,
    skills,
    fileMentions,
    inlineQuotes,
    attachments,
    quotes,
    goalMode,
    scheduledAtMs,
    ...(hasVisibleContent && scheduledMessageDrafts.has(draftKey())
      ? {
          scheduledMessage: {
            ...scheduledMessageDrafts.get(draftKey()),
            model: composerState.selectedModel,
            reasoningEffort: composerState.selectedEffort,
          },
        }
      : {}),
    ...(hasVisibleContent && typeof queueAnchorDrafts !== "undefined" && queueAnchorDrafts.has(draftKey())
      ? {
          queueInsertBeforeIds: [...queueAnchorDrafts.get(draftKey())],
        }
      : {}),
    ...(draftPermissionChoices.has(draftKey())
      ? {
          permissionMode: draftPermissionChoices.get(draftKey()),
          ...(typeof draftPermissionBackends !== "undefined" && draftPermissionBackends.has(draftKey())
            ? { permissionBackend: draftPermissionBackends.get(draftKey()) }
            : {}),
        }
      : {}),
  };
}
export function draftKey() {
  return readMainSessionState().selectedId || newDraftKey(creationProject, creationBackend, creationInstanceId);
}
export function storedDraft(key) {
  return {
    text: drafts.get(key) || "",
    skills: (skillDrafts.get(key) || []).map(skill => ({ ...skill })),
    fileMentions: (fileMentionDrafts.get(key) || []).map(item => ({ ...item })),
    inlineQuotes: (inlineQuoteDrafts.get(key) || []).map(item => ({ ...item })),
    attachments: attachmentDrafts.get(key) || [],
    quotes: typeof quoteDrafts !== "undefined" ? (quoteDrafts.get(key) || []).map(entry => ({ ...entry })) : [],
    goalMode: goalDrafts.get(key) || null,
    scheduledAtMs: scheduledAtDrafts.get(key) || null,
    ...(scheduledMessageDrafts.has(key) ? { scheduledMessage: scheduledMessageDrafts.get(key) } : {}),
    ...(typeof queueAnchorDrafts !== "undefined" && queueAnchorDrafts.has(key) ? { queueInsertBeforeIds: [...queueAnchorDrafts.get(key)] } : {}),
    ...(draftPermissionChoices.has(key)
      ? {
          permissionMode: draftPermissionChoices.get(key),
          ...(typeof draftPermissionBackends !== "undefined" && draftPermissionBackends.has(key)
            ? { permissionBackend: draftPermissionBackends.get(key) }
            : {}),
        }
      : {}),
  };
}
export function draftKeyBackend(key) {
  if (typeof key !== "string" || !isNewDraftKey(key)) return "";
  if (key === NEW_DRAFT_KEY) return (typeof draftPermissionBackends !== "undefined" ? draftPermissionBackends.get(key) : "") || creationBackend || "codex";
  if (key.startsWith("$new:claude:") || key.startsWith("$new:instance:claude:")) return "claude";
  if (key.startsWith("$new:instance:antigravity:")) return "antigravity";
  return "codex";
}
function normalizeStoredFileMention(item, textLen) {
  const normalized = normalizeFileMentionEntry(item, textLen);
  if (!normalized) return null;
  // 透传文档内联顺序 `_order`，避免同 `_offset` 混排的 @file 与 $skill 在草稿读写后发生顺序翻转。
  if (Number.isFinite(item?._order)) normalized._order = item._order;
  return normalized;
}
function normalizeStoredInlineQuote(item, textLen) {
  const normalized = normalizeInlineQuoteEntry(item, textLen);
  if (!normalized) return null;
  if (Number.isFinite(item?._order)) normalized._order = item._order;
  return normalized;
}
export function storeDraft(key, draft) {
  drafts.set(key, draft.text);
  skillDrafts.set(key, Array.isArray(draft.skills) ? draft.skills.map(skill => ({ ...skill })) : []);
  const textLen = String(draft.text ?? "").length;
  const nextFileMentions = Array.isArray(draft.fileMentions)
    ? draft.fileMentions
        .map(item => normalizeStoredFileMention(item, textLen))
        .filter(Boolean)
        .slice(0, MAX_FILE_MENTIONS)
    : [];
  if (nextFileMentions.length) fileMentionDrafts.set(key, nextFileMentions);
  else fileMentionDrafts.delete(key);
  const nextInlineQuotes = Array.isArray(draft.inlineQuotes)
    ? draft.inlineQuotes
        .map(item => normalizeStoredInlineQuote(item, textLen))
        .filter(Boolean)
        .slice(0, MAX_INLINE_QUOTES)
    : [];
  if (nextInlineQuotes.length) inlineQuoteDrafts.set(key, nextInlineQuotes);
  else inlineQuoteDrafts.delete(key);
  attachmentDrafts.set(key, draft.attachments || []);
  const nextQuotes = Array.isArray(draft.quotes) ? draft.quotes.map(entry => ({ ...entry })) : [];
  if (typeof quoteDrafts !== "undefined") {
    if (nextQuotes.length) quoteDrafts.set(key, nextQuotes);
    else quoteDrafts.delete(key);
  }
  if (draft.goalMode) goalDrafts.set(key, draft.goalMode);
  else goalDrafts.delete(key);
  if (Number.isSafeInteger(draft.scheduledAtMs) && draft.scheduledAtMs > 0) scheduledAtDrafts.set(key, draft.scheduledAtMs);
  else scheduledAtDrafts.delete(key);
  // 定时撤回元数据仅附着于非空草稿；清空全部可见内容时同步清除，防止陈旧模型/权限配置串入后续普通消息。
  const hasVisibleContent = Boolean(
    draft.text ||
      (Array.isArray(draft.skills) && draft.skills.length) ||
      nextFileMentions.length ||
      nextInlineQuotes.length ||
      (Array.isArray(draft.attachments) && draft.attachments.length) ||
      nextQuotes.length ||
      draft.goalMode ||
      (Number.isSafeInteger(draft.scheduledAtMs) && draft.scheduledAtMs > 0),
  );
  if (draft.scheduledMessage && hasVisibleContent) scheduledMessageDrafts.set(key, { ...draft.scheduledMessage });
  else scheduledMessageDrafts.delete(key);
  if (typeof queueAnchorDrafts !== "undefined") {
    const nextQueueInsertBeforeIds =
      typeof normalizeQueueInsertBeforeIds === "function"
        ? normalizeQueueInsertBeforeIds(draft.queueInsertBeforeIds)
        : Array.isArray(draft.queueInsertBeforeIds) && draft.queueInsertBeforeIds.length
          ? [...draft.queueInsertBeforeIds]
          : null;
    if (nextQueueInsertBeforeIds && hasVisibleContent) queueAnchorDrafts.set(key, nextQueueInsertBeforeIds);
    else queueAnchorDrafts.delete(key);
  }
  const permissionBackend = isNewDraftKey(key)
    ? typeof draft.permissionBackend === "string" && ["codex", "claude", "antigravity"].includes(draft.permissionBackend)
      ? draft.permissionBackend
      : draftKeyBackend(key)
    : "";
  if (permissionBackend && typeof draft.permissionMode === "string" && permissionModeKnown(permissionBackend, draft.permissionMode)) {
    draftPermissionChoices.set(key, draft.permissionMode);
    if (typeof draftPermissionBackends !== "undefined") draftPermissionBackends.set(key, permissionBackend);
  } else if (isNewDraftKey(key) && !draft.permissionMode) {
    draftPermissionChoices.delete(key);
    if (typeof draftPermissionBackends !== "undefined") draftPermissionBackends.delete(key);
  }
  void persistInputDraft(key).catch(() => {});
}
export function deleteDraft(key) {
  drafts.delete(key);
  skillDrafts.delete(key);
  fileMentionDrafts.delete(key);
  inlineQuoteDrafts.delete(key);
  attachmentDrafts.delete(key);
  if (typeof quoteDrafts !== "undefined") quoteDrafts.delete(key);
  goalDrafts.delete(key);
  scheduledAtDrafts.delete(key);
  scheduledMessageDrafts.delete(key);
  if (typeof queueAnchorDrafts !== "undefined") queueAnchorDrafts.delete(key);
  draftPermissionChoices.delete(key);
  if (typeof draftPermissionBackends !== "undefined") draftPermissionBackends.delete(key);
  void persistInputDraft(key, true).catch(() => {});
}
export function inputDraftEmpty(draft) {
  return (
    !draft?.text &&
    !draft?.skills?.length &&
    !draft?.fileMentions?.length &&
    !draft?.inlineQuotes?.length &&
    !draft?.attachments?.length &&
    !draft?.quotes?.length &&
    !draft?.goalMode &&
    !draft?.scheduledAtMs &&
    !draft?.scheduledMessage &&
    !draft?.permissionMode
  );
}
// 供侧栏“状态优先”排序切离缓冲判断会话是否存在未发送草稿（含非空文本、Skill、工作区文件提及、行内短引用、附件、引用、目标与定时）。
export function threadHasUnsentDraft(id) {
  if (typeof id !== "string" || !id) return false;
  const mainState = readMainSessionState();
  const draft = !mainState.creating && mainState.selectedId === id ? snapshotDraft() : storedDraft(id);
  return !!(
    String(draft?.text || "").trim() ||
    draft?.skills?.length ||
    draft?.fileMentions?.length ||
    draft?.inlineQuotes?.length ||
    draft?.attachments?.length ||
    draft?.quotes?.length ||
    draft?.goalMode ||
    (Number.isSafeInteger(draft?.scheduledAtMs) && draft.scheduledAtMs > 0)
  );
}
function reportDraftStorageError(error, generation, { scope = null, requireNoticeNode = false } = {}) {
  if (generation !== recoveryGeneration) return;
  if (scope !== null && scope !== recoveryScope) return;
  if (draftStorageError === error.name) return;
  draftStorageError = error.name || "Error";
  if (!requireNoticeNode || $("#notice")) notice(recoveryStorageMessage(error), true);
}
export function persistInputDraft(key, remove = false) {
  if (!recoveryScope || !session) return Promise.resolve();
  const scope = recoveryScope,
    generation = recoveryGeneration;
  let job = draftWrites.get(key);
  if (job?.scope === scope) {
    job.again = true;
    job.remove = remove;
    return job.promise;
  }
  job = { scope, again: false, remove, promise: null };
  job.promise = (async () => {
    do {
      job.again = false;
      if (generation !== recoveryGeneration || scope !== recoveryScope) return;
      const draft = storedDraft(key);
      if (job.remove || inputDraftEmpty(draft)) await recoveryStore.remove(scope, "draft", key);
      else await recoveryStore.put(scope, [{ kind: "draft", id: key, value: draft }]);
      draftStorageError = "";
    } while (job.again);
  })()
    .catch(error => {
      reportDraftStorageError(error, generation, { requireNoticeNode: true });
      throw error;
    })
    .finally(() => {
      if (draftWrites.get(key) === job) draftWrites.delete(key);
    });
  draftWrites.set(key, job);
  return job.promise;
}
export function restoreSmallInputRecoveries() {
  try {
    const records = JSON.parse(sessionStorage.getItem("elves-failed-inputs") || "[]");
    const deviceId = session?.device.id,
      scope = privateInputScope(session);
    let droppedLegacy = false;
    const retained = [];
    if (Array.isArray(records))
      for (const record of records) {
        // 用户已明确移除“排队消息已在其他操作中完成”提示，恢复会话存储时只剔除该类历史记录，保留其他作用域的有效记录。
        if (record?.recoveryReason === "queue-edit-ended") {
          droppedLegacy = true;
          continue;
        }
        retained.push(record);
        if (
          record?.deviceId === deviceId &&
          record.recoveryScope === scope &&
          typeof record.draft?.text === "string" &&
          validSkillSelection(record.draft.skills) &&
          validFileMentionSelection(record.draft.fileMentions) &&
          validInlineQuoteSelection(record.draft.inlineQuotes)
        )
          failedInputRecoveries.set(record.id, record);
      }
    if (droppedLegacy)
      try {
        if (retained.length) sessionStorage.setItem("elves-failed-inputs", JSON.stringify(retained));
        else sessionStorage.removeItem("elves-failed-inputs");
      } catch {}
  } catch {}
}
export function smallInputStorageRecord(record) {
  const serialized = JSON.stringify(record);
  return serialized.length <= 128 * 1024 ? serialized : null;
}
export function persistSmallInputRecoveries() {
  const serialized = JSON.stringify([...failedInputRecoveries.values()].filter(record => record.sessionRecovery));
  if (serialized.length > 256 * 1024) throw Object.assign(new Error("小文字恢复记录已达到会话存储上限。"), { name: "QuotaExceededError" });
  sessionStorage.setItem("elves-failed-inputs", serialized);
}
export function ordinaryInputRecord(record) {
  return record && ["send", "create", "editMessage"].includes(record.action) && !goalComposerAction(record.action, record.payload);
}
function inlineItemOrderKey(item) {
  return Number.isSafeInteger(item?._order) && item._order >= 0 ? item._order : null;
}
export function hasDraftChanged(draft, previous) {
  return (
    draft.text !== previous.text ||
    !sameSkills(draft.skills, previous.skills) ||
    draft.skills.some((skill, index) => {
      const prevSkill = previous.skills[index];
      const curOrder = inlineItemOrderKey(skill);
      const prevOrder = inlineItemOrderKey(prevSkill);
      return (skill._offset ?? 0) !== (prevSkill?._offset ?? 0) || (curOrder !== null && prevOrder !== null && curOrder !== prevOrder);
    }) ||
    !sameFileMentionsList(draft.fileMentions, previous.fileMentions) ||
    !sameInlineQuotesList(draft.inlineQuotes, previous.inlineQuotes) ||
    draft.attachments.length !== previous.attachments.length ||
    draft.attachments.some(
      (image, index) =>
        ["kind", "name", "mime", "size", "dataUrl", "source", "url"].some(name => image[name] !== previous.attachments[index]?.[name]) ||
        JSON.stringify(image.staged || null) !== JSON.stringify(previous.attachments[index]?.staged || null) ||
        JSON.stringify(image.files || []) !== JSON.stringify(previous.attachments[index]?.files || []) ||
        JSON.stringify(image.directories || []) !== JSON.stringify(previous.attachments[index]?.directories || []),
    ) ||
    !sameQuotesList(draft.quotes, previous.quotes) ||
    (draft.goalMode || null) !== (previous.goalMode || null) ||
    (draft.scheduledAtMs || null) !== (previous.scheduledAtMs || null) ||
    JSON.stringify(draft.scheduledMessage || null) !== JSON.stringify(previous.scheduledMessage || null) ||
    !sameQueueInsertBeforeIds(draft.queueInsertBeforeIds, previous.queueInsertBeforeIds) ||
    (draft.permissionMode || null) !== (previous.permissionMode || null)
  );
}
export function commitDraftIfChanged(key, draft, { getSelectedGoal = null, setSelectedGoal: assignSelectedGoal = null } = {}) {
  const previous = storedDraft(key);
  // 切换或卸载时，未编辑的本页旧稿不能覆盖其他页面已经保存的新稿。
  if (!hasDraftChanged(draft, previous)) return false;
  const currentGoal = typeof getSelectedGoal === "function" ? getSelectedGoal() : null;
  if (currentGoal && previous.goalMode === currentGoal) {
    // 编辑后即使又改回相同文字，也属于新草稿，不能被旧回执清空。
    const nextGoal = randomId();
    draft.goalMode = typeof assignSelectedGoal === "function" ? assignSelectedGoal(nextGoal) : nextGoal;
  }
  // storeDraft / deleteDraft 内部已自动调度 persistInputDraft，不再重复触发造成单次按键双倍写 IDB。
  if (typeof inputDraftEmpty === "function" && typeof deleteDraft === "function" && inputDraftEmpty(draft)) {
    deleteDraft(key);
  } else {
    storeDraft(key, draft);
  }
  return true;
}
export function purgeSubmittedDraftPersistence(key, payload, { scope = privateInputScope(session), deleteStoredDraft = true } = {}) {
  if (!key || !payload) return { draftDeleted: false, removedRecoveryIds: [], smallChanged: false };
  let draftDeleted = false;
  if (deleteStoredDraft && matchingDraft(storedDraft(key), payload)) {
    deleteDraft(key);
    cancelPromptOptimizationForScope(promptOptimizationScopeKey(scope, key, null), {
      notifyServer: true,
      clearOptimized: true,
    });
    draftDeleted = true;
  }
  let smallChanged = false;
  const removedRecoveryIds = [];
  const currentDeviceId = session?.device?.id;
  for (const [id, failed] of [...failedInputRecoveries.entries()]) {
    const failedKey =
      failed?.payload?.threadId || (failed?.payload?.backend ? newDraftKey(failed.payload.projectId, failed.payload.backend, failed.payload.instanceId) : "");
    if (failedKey !== key || failed.deviceId !== currentDeviceId) continue;
    if (failed.recoveryScope && failed.recoveryScope !== scope) continue;
    if (!matchingDraft(failed.draft, payload)) continue;
    failedInputRecoveries.delete(id);
    removedRecoveryIds.push(id);
    if (failed.sessionRecovery) {
      smallChanged = true;
    } else {
      const removeScope = failed.recoveryScope || scope || recoveryScope;
      if (removeScope) void recoveryStore.remove(removeScope, "failed", id).catch(() => {});
    }
  }
  if (smallChanged) {
    try {
      persistSmallInputRecoveries();
    } catch {}
  }
  return { draftDeleted, removedRecoveryIds, smallChanged };
}
export function rememberDraft() {
  const mainState = readMainSessionState();
  // 欢迎页/只读初始页没有激活的草稿，空编辑器不能覆盖已恢复的 $new 草稿；
  // 刚永久删除/关闭的会话在异步 history.back() popstate 离开前也不得将 DOM 残留草稿回写复活。
  if (!mainState.selectedId && !mainState.creating) return;
  if (!mainState.creating && mainState.selectedId && threadDeleted(mainState.selectedId)) return;
  if (editingQueuedMessage?.threadId === mainState.selectedId) {
    rememberQueuedMessageEdit();
    return;
  }
  commitDraftIfChanged(draftKey(), snapshotDraft(), {
    getSelectedGoal: () => readMainComposerState().selectedGoal,
    setSelectedGoal,
  });
}
export function persistQueuedEditDraft(edit, remove = false) {
  if (!recoveryScope || !session || edit?.deviceId !== session.device.id || threadEphemeralState(edit.threadId) === true) return Promise.resolve();
  const scope = recoveryScope,
    generation = recoveryGeneration,
    key = `$queue-edit:${edit.editId}`;
  let job = draftWrites.get(key);
  if (job?.scope === scope) {
    job.again = true;
    job.remove = remove;
    job.edit = edit;
    return job.promise;
  }
  job = { scope, edit, again: false, remove, promise: null };
  job.promise = (async () => {
    do {
      job.again = false;
      if (generation !== recoveryGeneration || scope !== recoveryScope) return;
      // 普通草稿和队列编辑使用不同记录；编辑文字时不能覆盖其他窗口后来保存的普通输入。
      const strip = edit => sanitizeQueuedEdit(edit);
      const value = { ...strip(job.edit), recoveryScope: scope };
      if (job.remove) await recoveryStore.remove(scope, "queue-edit", edit.editId);
      else await recoveryStore.put(scope, [{ kind: "queue-edit", id: edit.editId, value }]);
      draftStorageError = "";
    } while (job.again);
  })()
    .catch(error => {
      reportDraftStorageError(error, generation, { scope });
      throw error;
    })
    .finally(() => {
      if (draftWrites.get(key) === job) draftWrites.delete(key);
    });
  draftWrites.set(key, job);
  return job.promise;
}
export function persistQueuedEdits(required = false, threadIdOverride = null) {
  try {
    const strip = edit => sanitizeQueuedEdit(edit);
    if (queuedEdits.size) sessionStorage.setItem("elves-queue-edits", JSON.stringify([...queuedEdits.values()].map(strip)));
    else sessionStorage.removeItem("elves-queue-edits");
  } catch {
    if (required) throw new Error("无法保存队列编辑草稿，操作未提交。请允许此网页使用浏览器会话存储。");
    notice("无法保存队列编辑草稿，请保持页面打开并完成发送。", true);
  }
  const targetId = threadIdOverride || readMainSessionState().selectedId;
  const currentDeviceId = typeof session !== "undefined" ? session?.device?.id : null;
  if (typeof persistQueuedEditDraft === "function" && targetId && currentDeviceId && queuedEdits.get(targetId)?.deviceId === currentDeviceId)
    void persistQueuedEditDraft(queuedEdits.get(targetId)).catch(() => {});
}
export function rememberQueuedMessageEdit(required = false, pane = null) {
  const isSidePane = Boolean(pane && !pane.primaryMain);
  const edit = isSidePane ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage;
  const prompt = isSidePane ? pane.composer?.refs?.prompt : getMainPaneRef("prompt");
  if (edit?.state !== "editing" || !prompt) return;
  const activeSkills = isSidePane ? pane.composer?.state?.selectedSkills || [] : readMainComposerState().selectedSkills;
  const activeFileMentions = isSidePane ? pane.composer?.state?.selectedFileMentions || [] : readMainComposerState().selectedFileMentions || [];
  const activeInlineQuotes = isSidePane ? pane.composer?.state?.selectedInlineQuotes || [] : readMainComposerState().selectedInlineQuotes || [];
  const att = isSidePane ? pane.composer?.attachments : getMainPaneAttachments();
  const quotes = isSidePane ? pane.composer?.state?.quotedReferences || [] : readMainComposerState().quotedReferences || [];
  edit.text = prompt.value;
  // 与普通草稿一样保存 Skill、行内文件提及与行内短引用位置；不能在重开时只恢复序列化文字。
  edit.skills = activeSkills.map(skill => ({ ...skill }));
  edit.fileMentions = activeFileMentions.map(item => ({ ...item }));
  edit.inlineQuotes = activeInlineQuotes.map(item => ({ ...item }));
  edit.attachments = att?.snapshot?.() || [];
  edit.quotes = quotes.map(entry => ({ ...entry }));
  persistQueuedEdits(required, edit.threadId);
}
export function matchingDraft(draft, payload) {
  // Skill 跨过空白时可能得到相同 prompt，回执还需核对提交时的实际位置；
  // 发送载荷会剥离 path === "" 的失效 Skill，此处同步过滤后再与 payload.skills 比对，同时对比 submitted.skills 保护发后修改。
  const submitted = submittedDrafts.get(payload);
  const validDraftSkills = (draft.skills || []).filter(skill => {
    if (!skill || (skill.path !== undefined && !String(skill.path).trim())) return false;
    const path = String(skill.path || "").trim();
    const cmdSkill = isCommandSkillPath(path);
    return !cmdSkill && !["claude", "antigravity"].includes(skill.backend);
  });
  // 比对草稿与已提交载荷的引用时剔除随机生成的 `id`，防止回执核对因无意义临时 ID 漂移而误判为新改稿。
  const serializeQuotes = list =>
    serializeQuotesPayload(list || []).map(entry => {
      if (!entry || typeof entry !== "object") return entry;
      const { id: _ignoreId, ...rest } = entry;
      return rest;
    });
  const serializedDraft = serializeComposerPromptParts(
    draft.text,
    draft.skills,
    payload.goalMode === true,
    draft.fileMentions || [],
    payload.goalMode === true ? [] : draft.inlineQuotes || [],
  );
  const expectedPayloadQuotes =
    payload.goalMode === true ? [] : [...(draft.quotes || []).filter(q => q?.placement !== "inline"), ...serializedDraft.inlineQuotesWithRanges];
  const quotesMatch = (left, right) => JSON.stringify(serializeQuotes(left)) === JSON.stringify(serializeQuotes(right));
  return (
    (!submitted ||
      (draft.text === submitted.text &&
        sameSkills(draft.skills || [], submitted.skills || []) &&
        JSON.stringify((draft.skills || []).map(skill => skill._offset ?? 0)) === JSON.stringify((submitted.skills || []).map(skill => skill._offset ?? 0)) &&
        sameFileMentionsList(draft.fileMentions || [], submitted.fileMentions || []) &&
        sameInlineQuotesList(draft.inlineQuotes || [], submitted.inlineQuotes || []) &&
        quotesMatch(draft.quotes, submitted.quotes) &&
        (draft.goalMode || null) === (submitted.goalMode || null))) &&
    (!submitted || draft.scheduledMessage?.withdrawalId === submitted.scheduledMessage?.withdrawalId) &&
    (!submitted ||
      (typeof sameQueueInsertBeforeIds === "function"
        ? sameQueueInsertBeforeIds(draft.queueInsertBeforeIds, submitted.queueInsertBeforeIds)
        : JSON.stringify(draft.queueInsertBeforeIds || null) === JSON.stringify(submitted.queueInsertBeforeIds || null))) &&
    (submitted ||
      payload.queueInsertBeforeIds === undefined ||
      (typeof sameQueueInsertBeforeIds === "function"
        ? sameQueueInsertBeforeIds(draft.queueInsertBeforeIds, payload.queueInsertBeforeIds)
        : JSON.stringify(draft.queueInsertBeforeIds || null) === JSON.stringify(payload.queueInsertBeforeIds || null))) &&
    !!draft.goalMode === (payload.goalMode === true) &&
    (draft.scheduledAtMs || null) === (payload.scheduledAtMs || null) &&
    // 默认或记住的权限由发送阶段补齐；回执仍比较提交时的原草稿，避免误判未修改或清除后来显式选择。
    (draft.permissionMode || "configured") === ((submitted || payload).permissionMode || "configured") &&
    serializedDraft.prompt === payload.prompt &&
    sameSkills(validDraftSkills, payload.skills || []) &&
    quotesMatch(expectedPayloadQuotes, payload.quotes) &&
    JSON.stringify(
      (draft.attachments || [])
        .filter(entry => ["inline", "staged-image"].includes(entry.kind))
        .map(({ name, mime, dataUrl, size, staged }) => (staged ? { name, mime, size, staged } : { name, mime, dataUrl, size })),
    ) === JSON.stringify(payload.images || []) &&
    // 文件/文件夹随草稿保存；旧发送回执不能清除后来选择的同名但内容不同的本机附件。
    JSON.stringify((draft.attachments || []).filter(entry => ["file", "folder"].includes(entry.kind))) === JSON.stringify(payload.files || [])
  );
}
