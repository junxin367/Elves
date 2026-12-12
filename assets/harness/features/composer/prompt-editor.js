// 消息输入编辑器：对外统一的编辑器门面（底层已切换为纯 ProseMirror 内核 prosemirror-prompt.js），
// 提供 Skill/目标/定时原子节点管理、纯文本与文档坐标互转、焦点与多面板隔离、高度自适应与剪贴板切片序列化。

import { TextSelection, closeHistory } from "../../vendor/prosemirror.esm.js";
import { canonicalSkillPathKey, commandSkillBackendFromPath } from "../../skill-path.js";
import { isAndroidContainer } from "../../platform.js";
import { serializeRichSkillSelection } from "../../ui/clipboard.js";
import {
  canMainPaneTakeFocus, conversationPaneFromNode, getFocusedConversationPane,
  getMainPaneComposer, getMainPaneRef, readMainComposerState, readMainSessionState
} from "../../core/pane-registry.js";
import { getPageLeaving, session } from "../../core/state.js";
import { isElvesClient } from "../main-navigation.js";
import { expandComposerForApprovalEditing } from "../approval-deck.js";
import { setSelectedSkills } from "./skill-catalog.js";
import { setSelectedGoal } from "../goal/state.js";
import { setSelectedScheduledAt } from "./scheduled-state.js";
import { privateInputScope } from "../session/capabilities.js";
import { formatFileMentionToken, normalizeFileMentionPath } from "./file-mentions.js";
import { formatInlineQuoteToken, isInlineQuoteCandidate } from "../quotes/model.js";
import {
  buildDocFromParts, buildPlainTextSlice, clampInlinePos,
  createFileMentionChipElement, createInlineQuoteChipElement, createSkillChipElement,
  destroyProseMirrorPrompt, docToPlainText, docTokenPlacements,
  extractStateFromDoc, getPromptPmView, insertPmFileMentionAtCaret, insertPmFileMentionAtRange,
  insertPmGoalAtSlash, insertPmInlineQuoteAtCaret, insertPmInlineQuoteAtRange, insertPmSkillAtSlash,
  mountProseMirrorPrompt, pastePmCodexSkills, pastePmInlineMentions, plainOffsetToPmPos, pmFileMentionNodeKey,
  pmInlineQuoteNodeKey, pmPosToPlainOffset, pmSkillNodeKey, pmTokensBeforePos, readPmSlashSnapshot,
  removePmInlineQuoteById, resolvePmDocRange, serializePmRangeForClipboard, syncDomSelectionToView,
  syncPmSkillMentions, syncPromptEmptyClasses
} from "./prosemirror-prompt.js";

// 用户要求（UI-004）：统一称“思考深度”；文案真源已下沉至无 DOM 依赖的根目录模块 display-labels.js，此处保留兼容重导出。
export { effortLabels } from "../../display-labels.js";
export {
  clampInlinePos, createFileMentionChipElement, createInlineQuoteChipElement, destroyProseMirrorPrompt, getPromptPmView,
  insertPmFileMentionAtCaret, insertPmFileMentionAtRange, insertPmGoalAtSlash, insertPmInlineQuoteAtCaret,
  insertPmInlineQuoteAtRange, insertPmSkillAtSlash, mountProseMirrorPrompt, pastePmCodexSkills, pastePmInlineMentions,
  pmFileMentionNodeKey, pmInlineQuoteNodeKey, removePmInlineQuoteById, resolvePmDocRange, syncPmSkillMentions
};

export const skillIdentity = skill => `${String(skill?.name || "").trim()}\0${canonicalSkillPathKey(String(skill?.path || ""))}`;
export const sameSkills = (left, right) => JSON.stringify(left.map(skillIdentity)) === JSON.stringify(right.map(skillIdentity));
export const skillNodeKey = pmSkillNodeKey;

export function skillVisibleName(skill) {
  const name = String(skill?.name || "").trim();
  const displayName = typeof skill?.displayName === "string" ? skill.displayName.trim() : "";
  if (displayName && displayName !== name) return displayName;
  if (!name) return "";
  return name.split(":").map(part => part.split("-").filter(Boolean)
    .map(word => word[0].toLocaleUpperCase() + word.slice(1)).join(" ")).join(": ");
}

const goalPromptTokenKey = "composer-goal";
const scheduledPromptTokenKey = "composer-scheduled";

function promptEditorState(prompt) {
  if (prompt?._editorState) {
    const custom = prompt._editorState;
    if (typeof custom.getSelectedFileMentions === "function"
        && typeof custom.setSelectedFileMentions === "function"
        && typeof custom.getSelectedInlineQuotes === "function"
        && typeof custom.setSelectedInlineQuotes === "function") {
      return custom;
    }
    return {
      getSelectedSkills: () => custom.getSelectedSkills?.() || [],
      setSelectedSkills: value => custom.setSelectedSkills?.(value),
      getSelectedFileMentions: () => custom.getSelectedFileMentions?.() || [],
      setSelectedFileMentions: value => custom.setSelectedFileMentions?.(value),
      getSelectedInlineQuotes: () => custom.getSelectedInlineQuotes?.() || [],
      setSelectedInlineQuotes: value => custom.setSelectedInlineQuotes?.(value),
      getSelectedGoal: () => custom.getSelectedGoal?.() ?? null,
      setSelectedGoal: value => custom.setSelectedGoal?.(value),
      getSelectedScheduledAt: () => custom.getSelectedScheduledAt?.() ?? null,
      setSelectedScheduledAt: value => custom.setSelectedScheduledAt?.(value)
    };
  }
  return {
    getSelectedSkills: () => readMainComposerState().selectedSkills,
    setSelectedSkills: value => setSelectedSkills(value),
    getSelectedFileMentions: () => readMainComposerState().selectedFileMentions || [],
    setSelectedFileMentions: value => {
      const setter = getMainPaneComposer()?.setSelectedFileMentions;
      if (typeof setter === "function") setter(value);
    },
    getSelectedInlineQuotes: () => readMainComposerState().selectedInlineQuotes || [],
    setSelectedInlineQuotes: value => {
      const setter = getMainPaneComposer()?.setSelectedInlineQuotes;
      if (typeof setter === "function") setter(value);
    },
    getSelectedGoal: () => readMainComposerState().selectedGoal,
    setSelectedGoal: value => setSelectedGoal(value),
    getSelectedScheduledAt: () => readMainComposerState().selectedScheduledAt,
    setSelectedScheduledAt: value => setSelectedScheduledAt(value)
  };
}

function promptTokenKey(node) {
  if (!node || node.nodeType !== Node.ELEMENT_NODE) return null;
  if (node.classList.contains("inline-goal")) return goalPromptTokenKey;
  if (node.classList.contains("inline-scheduled")) return scheduledPromptTokenKey;
  if (node.classList.contains("inline-file")) return node.dataset.fileKey || null;
  if (node.classList.contains("inline-quote")) return node.dataset.quoteKey || null;
  return node.classList.contains("inline-skill") ? node.dataset.skillKey : null;
}

const promptLineBlocks = new Set(["DIV", "P"]);
export function promptDomText(prompt) {
  if (!prompt) return "";
  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) return docToPlainText(ctrl.view.state.doc);
  if (!prompt.childNodes) return String(prompt.value ?? "");
  let text = "", pendingBlockBreak = false;
  const appendBlockBreak = () => {
    if (text && !text.endsWith("\n")) text += "\n";
    pendingBlockBreak = false;
  };
  const visit = node => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (pendingBlockBreak) appendBlockBreak();
      text += node.data;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || promptTokenKey(node) || node.hasAttribute?.("data-prompt-tail")) return;
    if (node.tagName === "BR") { pendingBlockBreak = false; text += "\n"; return; }
    const block = promptLineBlocks.has(node.tagName);
    if (block && text) appendBlockBreak();
    for (const child of node.childNodes) visit(child);
    if (block) pendingBlockBreak = true;
  };
  for (const child of prompt.childNodes) visit(child);
  return text;
}

export function promptPlainText(prompt = getMainPaneRef("prompt")) {
  if (!prompt) return "";
  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) return docToPlainText(ctrl.view.state.doc);
  return typeof prompt.value === "string" && !prompt.childNodes ? prompt.value : promptDomText(prompt);
}

// 【向后兼容空操作导出（计划退役：v0.3.0 或 2026-06-30 前随测试桩清理后删除，已在架构优化方向索引退役清理台账登记）】
// ProseMirror 单源文档模型下无需维护旁路 canonical 文本缓存，保留空操作导出维持调用方兼容。
export function forgetPromptCanonicalText() {}
export function restorePromptCanonicalContent() {}

export function syncPromptTrailingBreak(prompt) {
  if (!prompt) return;
  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) {
    syncPromptEmptyClasses(prompt, ctrl.view.state.doc);
  }
}

export function promptBoundaryOffset(prompt, container, boundary) {
  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) {
    try {
      const pos = ctrl.view.posAtDOM(container, boundary);
      return pmPosToPlainOffset(ctrl.view.state.doc, pos);
    } catch {}
  }
  if (typeof document?.createRange === "function") {
    const range = document.createRange();
    range.selectNodeContents(prompt);
    range.setEnd(container, boundary);
    return promptDomText(range.cloneContents()).length;
  }
  return 0;
}

export function resolvePromptSelectionRange(prompt = getMainPaneRef("prompt"), rangeOverride = null, { requireNonCollapsed = false } = {}) {
  if (!prompt) return null;
  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) {
    const pmRange = resolvePmDocRange(prompt, rangeOverride, { requireNonCollapsed });
    if (!pmRange) return null;
    return { pmFrom: pmRange.from, pmTo: pmRange.to, collapsed: pmRange.from === pmRange.to };
  }
  const isValid = candidate => Boolean(
    candidate
    && (!requireNonCollapsed || !candidate.collapsed)
    && prompt.contains?.(candidate.startContainer)
    && prompt.contains?.(candidate.endContainer)
  );
  if (isValid(rangeOverride)) return rangeOverride;
  const selection = typeof window !== "undefined" ? window.getSelection?.() : null;
  const activeRange = selection?.rangeCount ? selection.getRangeAt(0) : null;
  return isValid(activeRange) ? activeRange : null;
}

export function promptSelection(prompt = getMainPaneRef("prompt"), rangeOverride = null) {
  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) {
    const doc = ctrl.view.state.doc;
    const resolved = resolvePmDocRange(prompt, rangeOverride) || {
      from: ctrl.view.state.selection.from,
      to: ctrl.view.state.selection.to
    };
    return {
      start: pmPosToPlainOffset(doc, resolved.from),
      end: pmPosToPlainOffset(doc, resolved.to),
      startTokens: pmTokensBeforePos(doc, resolved.from),
      endTokens: pmTokensBeforePos(doc, resolved.to),
      pmFrom: resolved.from,
      pmTo: resolved.to
    };
  }
  const length = promptPlainText(prompt).length;
  const start = Number.isInteger(prompt?.selectionStart) ? Math.min(length, Math.max(0, prompt.selectionStart)) : length;
  const end = Number.isInteger(prompt?.selectionEnd) ? Math.min(length, Math.max(start, prompt.selectionEnd)) : start;
  return { start, end, startTokens: new Set(), endTokens: new Set() };
}

export function promptTokensBeforeBoundary(prompt, container, boundary) {
  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) {
    try {
      const pos = ctrl.view.posAtDOM(container, boundary);
      return pmTokensBeforePos(ctrl.view.state.doc, pos);
    } catch {}
  }
  const keys = new Set();
  if (!prompt?.childNodes) return keys;
  let found = false;
  const collect = node => {
    const key = promptTokenKey(node);
    if (key) { keys.add(key); return; }
    if (node.nodeType === Node.ELEMENT_NODE) for (const child of node.childNodes) collect(child);
  };
  const visit = node => {
    if (found) return;
    const key = promptTokenKey(node);
    if (key) {
      if (node === container || node.contains?.(container)) {
        if (node === container && boundary >= (node.childNodes?.length ?? 0)) keys.add(key);
        found = true;
        return;
      }
      keys.add(key);
      return;
    }
    if (node === container) {
      if (node.nodeType === Node.ELEMENT_NODE)
        for (let idx = 0; idx < Math.min(Math.max(0, boundary), node.childNodes.length); idx++)
          collect(node.childNodes[idx]);
      found = true;
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE) for (const child of node.childNodes) visit(child);
  };
  visit(prompt);
  return keys;
}

export function setPromptSelection(prompt, start, end = start, afterSkills = true) {
  if (!prompt?.isConnected) return;
  // 多面板焦点与选区隔离：若文档焦点处于其他控件、聚焦面板归属另一面板，或当前 window.getSelection()
  // 存在位于另一面板内的非折叠选区，禁止当前面板改写全局选区，防止篡改用户正在查看或编辑的另一面板。
  const doc = prompt.ownerDocument || (typeof document !== "undefined" ? document : null);
  const active = doc?.activeElement || null;
  if (active && active !== doc?.body && active !== doc?.documentElement
      && active !== prompt && !prompt.contains?.(active)) {
    return;
  }
  const promptOwner = typeof conversationPaneFromNode === "function" ? conversationPaneFromNode(prompt) : null;
  if (promptOwner && typeof getFocusedConversationPane === "function") {
    const focused = getFocusedConversationPane();
    if (focused && focused !== promptOwner && !focused.disposed && focused.visible && active !== prompt) {
      return;
    }
  }
  const selection = typeof window !== "undefined" ? window.getSelection?.() : null;
  if (selection && !selection.isCollapsed && selection.rangeCount && typeof conversationPaneFromNode === "function") {
    const selOwner = conversationPaneFromNode(selection.anchorNode);
    if (selOwner && selOwner !== promptOwner && active !== prompt) {
      return;
    }
  }
  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) {
    const view = ctrl.view;
    const pmDoc = view.state.doc;
    // 默认按 (start, end, startTokens/endTokens) 重新投影到当前文档坐标系，防止文档前部插入
    // goalBadge / scheduledBadge 后复用旧 pmFrom/pmTo 导致光标漂移或落入非 inline 边界；
    // 仅显式标记 exactPmRange: true 时直接采用传入的 pmFrom/pmTo，并统一做 inline 钳位。
    const useExactPm = Boolean(afterSkills?.exactPmRange);
    const rawFrom = useExactPm && Number.isInteger(afterSkills?.pmFrom)
      ? afterSkills.pmFrom
      : plainOffsetToPmPos(pmDoc, start, afterSkills?.startTokens ?? afterSkills);
    const rawTo = useExactPm && Number.isInteger(afterSkills?.pmTo)
      ? afterSkills.pmTo
      : plainOffsetToPmPos(pmDoc, end, afterSkills?.endTokens ?? afterSkills);
    const lo = Math.min(rawFrom, rawTo);
    const hi = Math.max(rawFrom, rawTo);
    const fromPos = clampInlinePos(pmDoc, lo, 1);
    const toPos = lo === hi ? fromPos : Math.max(fromPos, clampInlinePos(pmDoc, hi, -1));
    try {
      const nextSel = TextSelection.create(pmDoc, fromPos, toPos);
      view.dispatch(view.state.tr.setSelection(nextSel).setMeta("addToHistory", false).setMeta("elvesSyncSource", "silent"));
      // 用户要求（2026-12-09）：通过左下角「+」菜单点击「目标」后光标必须落在「目标」标签之后（与 `/` 路径一致）。
      // 失焦期间改写文档（如「+」菜单点击「目标」/「定时发送」）不会写回浏览器 DOM Selection，且 ProseMirror domSel.synced 可能仍保持 true；
      // 若此时 nextSel 恰好与 view.state.selection 相等，updateStateInner 会跳过 domSel.sync() 导致可见光标滞留在标签左侧的旧 DOM 位置。
      // 编辑器已获焦且非输入法组合期间，显式调用 view.focus() 强制同步 DOM 选区，确保可见光标与 ProseMirror 权威选区一致。
      if (!ctrl.isComposing?.() && !view.composing && typeof view.hasFocus === "function" && view.hasFocus() && typeof view.focus === "function") {
        view.focus();
      }
    } catch {}
  }
}

function promptHasContent(prompt) {
  const plain = typeof prompt?.value === "string" ? prompt.value : promptPlainText(prompt);
  return !!prompt && (!!plain || !!prompt.querySelector?.(".inline-skill,.inline-file,.inline-quote,.inline-goal,.inline-scheduled"));
}

function shouldAutoFocusEmptyPrompt() {
  // 用户要求切换会话时即使编辑区无内容也将光标焦点放入编辑区；
  // 遵循项目跨端焦点规范：PC 端（Elves 客户端与 PC 网页含窄窗）自动聚焦，Android App 与纯触屏移动网页不因空输入框自动唤起软键盘；
  // 右侧同文档侧边会话面板拥有独立的编辑器实例与焦点调度，此处只控制主会话编辑区。
  if (typeof isAndroidContainer === "function" && isAndroidContainer()) return false;
  if (typeof isElvesClient === "function" && isElvesClient()) return true;
  if (typeof matchMedia !== "function") return true;
  return !matchMedia("(hover: none) and (pointer: coarse)")?.matches;
}

function canAutoFocusPrompt(prompt, { allowEmpty = false } = {}) {
  return !!prompt && (promptHasContent(prompt) || allowEmpty && shouldAutoFocusEmptyPrompt());
}

export function focusPromptEnd(prompt = getMainPaneRef("prompt"), { allowEmpty = false } = {}) {
  if (!prompt?.isConnected || prompt.disabled || !canAutoFocusPrompt(prompt, { allowEmpty })
      || prompt.closest?.(".composer.is-compact-for-approval")
      || prompt.closest?.("[hidden],[inert]") || document.querySelector?.("dialog[open]")) return false;
  // 用户要求切换会话后有内容从末尾续写、无内容在 PC 端也将光标放入编辑区；数值末尾还须越过尾部 Skill/目标/定时标签，不改写草稿。
  prompt.focus({ preventScroll: true });
  if (document.activeElement !== prompt) return false;
  const len = (typeof prompt.value === "string" ? prompt.value : promptPlainText(prompt)).length;
  setPromptSelection(prompt, len, len, true);
  resizeEditorInput(prompt, { followEnd: true });
  return true;
}

let requestedPromptEndFocus = null;
export function requestPromptEndFocus() {
  requestedPromptEndFocus?.cancel();
  const prompt = getMainPaneRef("prompt");
  if (!prompt?.isConnected || !canAutoFocusPrompt(prompt, { allowEmpty: true })) return;
  const scope = privateInputScope(session);
  if (!scope || !readMainSessionState().selectedId) return;
  const request = { prompt, scope, threadId: readMainSessionState().selectedId, version: readMainSessionState().selectionVersion, cancel: null };
  const cancel = () => {
    if (requestedPromptEndFocus === request) requestedPromptEndFocus = null;
    for (const name of ["pointerdown", "keydown", "beforeinput", "compositionstart", "visibilitychange"])
      document.removeEventListener(name, cancel, true);
    window.removeEventListener("blur", cancel);
    window.removeEventListener("pagehide", cancel);
  };
  request.cancel = cancel;
  requestedPromptEndFocus = request;
  // 会话或实例补读可能晚于草稿恢复；等待可编辑时的新点击、键盘操作或离开页面优先，不能迟到抢回光标。
  for (const name of ["pointerdown", "keydown", "beforeinput", "compositionstart", "visibilitychange"])
    document.addEventListener(name, cancel, true);
  window.addEventListener("blur", cancel);
  window.addEventListener("pagehide", cancel);
  syncRequestedPromptEndFocus();
}

export function syncRequestedPromptEndFocus() {
  const request = requestedPromptEndFocus;
  if (!request) return;
  const prompt = getMainPaneRef("prompt");
  if (request.prompt !== prompt || !prompt?.isConnected || request.threadId !== readMainSessionState().selectedId
      || request.version !== readMainSessionState().selectionVersion || request.scope !== privateInputScope(session)
      || getPageLeaving() || document.hidden || document.hasFocus?.() === false
      || prompt.closest?.(".composer.is-compact-for-approval")
      || prompt.closest?.("[hidden],[inert]")
      || document.querySelector?.("dialog[open]") || !canAutoFocusPrompt(prompt, { allowEmpty: true })) {
    request.cancel();
    return;
  }
  // 会话加载或队列编辑补全期间输入框短暂 disabled：保留聚焦请求等待解禁，不能提前 cancel 吞掉自动聚焦。
  if (prompt.disabled) return;
  if (typeof canMainPaneTakeFocus === "function" && !canMainPaneTakeFocus(prompt)) {
    request.cancel();
    return;
  }
  if (focusPromptEnd(prompt, { allowEmpty: true })) request.cancel();
}

export function skillToken(skill) {
  return createSkillChipElement(skill);
}

export function promptTokenPlacements(prompt = getMainPaneRef("prompt")) {
  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) return docTokenPlacements(ctrl.view.state.doc, ctrl.view);
  return [];
}

export function promptSkillPlacements(prompt = getMainPaneRef("prompt")) {
  return promptTokenPlacements(prompt).filter(placement => placement.nodeType === "skillMention");
}

export function promptFileMentionPlacements(prompt = getMainPaneRef("prompt")) {
  return promptTokenPlacements(prompt).filter(placement => placement.nodeType === "fileMention");
}

export function promptSlashSegmentStart(prompt = getMainPaneRef("prompt"), selection = null, placements = null) {
  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) {
    return readPmSlashSnapshot(ctrl.view.state, ctrl.view).minStart;
  }
  if (!prompt?.childNodes?.length) return 0;
  const activeSelection = selection || promptSelection(prompt);
  const cursor = activeSelection.start;
  let boundary = 0;
  for (const placement of (placements || promptTokenPlacements(prompt))) {
    if (placement.offset < cursor
        || (placement.offset === cursor && activeSelection.startTokens?.has?.(placement.key))) {
      if (placement.offset > boundary) boundary = placement.offset;
    }
  }
  return boundary;
}

// 为 Slash 查询与抑制评估提供单次采集的实时同坐标系快照（ProseMirror 下直接以 \uFFFC 投影隔离内联原子节点）。
export function promptSlashSnapshot(prompt = getMainPaneRef("prompt")) {
  if (!prompt) return null;
  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) {
    return readPmSlashSnapshot(ctrl.view.state, ctrl.view);
  }
  return {
    value: String(prompt.value ?? ""),
    selectionStart: prompt.selectionStart,
    selectionEnd: prompt.selectionEnd,
    collapsed: prompt.selectionStart === prompt.selectionEnd,
    minStart: 0,
    tokenOffsets: null,
    selection: null
  };
}

export function writePromptContent(prompt, text, skills, goalMode, scheduledAt, options = {}, maybeOptions = null) {
  if (!prompt) return;
  const state = promptEditorState(prompt);
  const effectiveOptions = Array.isArray(options) ? (maybeOptions || {}) : (options || {});
  const explicitFileMentions = Array.isArray(options) ? options : effectiveOptions.fileMentions;
  const explicitInlineQuotes = effectiveOptions.inlineQuotes;
  const effectiveSkills = skills !== undefined ? skills : state.getSelectedSkills();
  const effectiveFileMentions = explicitFileMentions !== undefined ? explicitFileMentions : state.getSelectedFileMentions();
  const effectiveInlineQuotes = explicitInlineQuotes !== undefined ? explicitInlineQuotes : state.getSelectedInlineQuotes();
  const effectiveGoalMode = goalMode !== undefined ? Boolean(goalMode) : Boolean(state.getSelectedGoal());
  const effectiveScheduledAt = scheduledAt !== undefined ? scheduledAt : state.getSelectedScheduledAt();
  const nextDoc = buildDocFromParts(
    String(text ?? ""),
    effectiveSkills,
    effectiveGoalMode,
    effectiveScheduledAt,
    effectiveFileMentions,
    effectiveInlineQuotes
  );
  const extracted = extractStateFromDoc(nextDoc);

  // 同步外部状态投影，确保 _offset 与单一文档树一致。
  state.setSelectedSkills(extracted.skills);
  state.setSelectedFileMentions(extracted.fileMentions);
  state.setSelectedInlineQuotes(extracted.inlineQuotes);

  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) {
    if (effectiveOptions.resetHistory === true) {
      ctrl.resetState(nextDoc, { silent: true });
      return;
    }
    const view = ctrl.view;
    if (nextDoc.eq(view.state.doc)) {
      syncPromptEmptyClasses(prompt, view.state.doc);
      return;
    }
    const tr = view.state.tr
      .replaceWith(0, view.state.doc.content.size, nextDoc.content)
      .setMeta("elvesSyncSource", "programmatic");
    if (effectiveOptions.addToHistory === false) tr.setMeta("addToHistory", false);
    view.dispatch(tr);
    return;
  }
  // 无 ProseMirror 视图的极简 mock 测试对象回退。
  if (typeof prompt.value === "string" && !prompt.childNodes) {
    prompt.value = String(text ?? "");
  }
}

export function ensureScheduledPromptSpacing(prompt = getMainPaneRef("prompt")) {
  const state = promptEditorState(prompt);
  const scheduled = state.getSelectedScheduledAt();
  const goal = state.getSelectedGoal();
  if (!prompt || !scheduled || goal) return 0;
  const text = promptPlainText(prompt);
  const currentSkills = state.getSelectedSkills() || [];
  const currentFileMentions = state.getSelectedFileMentions() || [];
  const currentInlineQuotes = state.getSelectedInlineQuotes() || [];
  if (text.startsWith(" ")
      && !currentSkills.some(skill => (skill._offset || 0) === 0)
      && !currentFileMentions.some(item => (item._offset || 0) === 0)
      && !currentInlineQuotes.some(item => (item._offset || 0) === 0)) {
    return 0;
  }
  // 用户要求定时标签与光标间自动留一个实际空格；只补缺失的首空格，正文、Skill、行内文件提及与行内短引用的原位置同步后移。
  const shiftedSkills = currentSkills.map(skill => ({ ...skill, _offset: (skill._offset || 0) + 1 }));
  const shiftedFileMentions = currentFileMentions.map(item => ({ ...item, _offset: (item._offset || 0) + 1 }));
  const shiftedInlineQuotes = currentInlineQuotes.map(item => ({ ...item, _offset: (item._offset || 0) + 1 }));
  state.setSelectedSkills(shiftedSkills);
  state.setSelectedFileMentions(shiftedFileMentions);
  state.setSelectedInlineQuotes(shiftedInlineQuotes);
  writePromptContent(prompt, ` ${text}`, shiftedSkills, false, scheduled, {
    fileMentions: shiftedFileMentions,
    inlineQuotes: shiftedInlineQuotes
  });
  return 1;
}

export function syncSelectedSkillsFromPrompt(prompt = getMainPaneRef("prompt")) {
  if (!prompt) return;
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return;
  const state = promptEditorState(prompt);
  const extracted = extractStateFromDoc(ctrl.view.state.doc);
  if (!extracted.hasGoal && state.getSelectedGoal()) state.setSelectedGoal(null);
  if (extracted.scheduledAtMs == null && state.getSelectedScheduledAt()) state.setSelectedScheduledAt(null);
  state.setSelectedSkills(extracted.skills);
  state.setSelectedFileMentions(extracted.fileMentions);
  state.setSelectedInlineQuotes(extracted.inlineQuotes);
}

export function replacePromptRange(prompt, replacement, start, end, selectionMode = "preserve", options = {}) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return;
  const view = ctrl.view;
  syncDomSelectionToView(view, prompt);
  const doc = view.state.doc;
  const plainLen = docToPlainText(doc).length;
  const first = Math.min(Math.max(0, Number.isFinite(start) ? start : 0), plainLen);
  const last = Math.min(Math.max(first, Number.isFinite(end) ? end : first), plainLen);

  const curSel = view.state.selection;
  const selStart = pmPosToPlainOffset(doc, curSel.from);
  const selEnd = pmPosToPlainOffset(doc, curSel.to);

  let rawFrom, rawTo;
  if (options.pmRange && Number.isInteger(options.pmRange.from) && Number.isInteger(options.pmRange.to)) {
    rawFrom = options.pmRange.from;
    rawTo = options.pmRange.to;
  } else if (selStart === first && selEnd === last) {
    // 选区与目标文本偏移精确一致时，直接使用 ProseMirror 权威文档区间，天然涵盖选区内所有原子节点且不伤两侧芯片。
    rawFrom = curSel.from;
    rawTo = curSel.to;
  } else {
    rawFrom = plainOffsetToPmPos(doc, first, true);
    rawTo = first === last ? rawFrom : plainOffsetToPmPos(doc, last, false);
    if (rawTo < rawFrom) rawTo = rawFrom;
  }
  const from = clampInlinePos(doc, Math.min(rawFrom, rawTo), 1);
  const to = rawFrom === rawTo ? from : Math.max(from, clampInlinePos(doc, Math.max(rawFrom, rawTo), -1));

  const slice = buildPlainTextSlice(replacement);
  const tr = (options.separateHistory ? closeHistory(view.state.tr) : view.state.tr)
    .replaceRange(from, to, slice)
    .setMeta("elvesSyncSource", options.syncSource || "programmatic");
  if (options.addToHistory === false) tr.setMeta("addToHistory", false);
  if (options.inputType) tr.setMeta("inputType", options.inputType);

  const mappedEnd = clampInlinePos(tr.doc, tr.mapping.map(to, 1), -1);
  const mappedStart = clampInlinePos(tr.doc, Math.min(mappedEnd, tr.mapping.map(from, -1)), 1);
  try {
    if (selectionMode === "select") {
      tr.setSelection(TextSelection.create(tr.doc, mappedStart, Math.max(mappedStart, mappedEnd)));
    } else if (selectionMode === "start") {
      tr.setSelection(TextSelection.create(tr.doc, mappedStart));
    } else if (selectionMode === "end") {
      tr.setSelection(TextSelection.create(tr.doc, mappedEnd));
    } else {
      const nextFrom = clampInlinePos(tr.doc, tr.mapping.map(curSel.from), 1);
      const nextTo = clampInlinePos(tr.doc, tr.mapping.map(curSel.to), -1);
      tr.setSelection(TextSelection.create(tr.doc, nextFrom, Math.max(nextFrom, nextTo)));
    }
  } catch {}
  if (options.syncSource === "user") tr.scrollIntoView();

  view.dispatch(tr);
  if (options.separateHistory) ctrl.closeHistoryGroup();
}

export function composerPrompt(
  text = getMainPaneRef("prompt")?.value || "",
  skills = readMainComposerState().selectedSkills,
  goalMode = false,
  fileMentions = [],
  inlineQuotes = [],
  inlineRangeSink = null,
  fileMentionRangeSink = null
) {
  const body = String(text ?? "").replace(/\r\n?/g, "\n");
  // 对齐 Codex App preserveUnresolvedSkillMentions=false：发送序列化自动剥离失效/无路径 Skill（path === ""），草稿文档仍保留。
  // 第 4/5 参数 fileMentions / inlineQuotes 默认 [] 以保持纯函数向后兼容，绝不隐式读取主面板全局状态污染侧边会话与单测。
  // 每个有效内联 Skill / 文件提及 / 行内短引用按 (offset, order, kindOrder, index) 升序原位插入，正文中手写的同名标记仍保留原位。
  const ordered = [];
  for (const [index, skill] of (skills || []).entries()) {
    if (!skill?.name || (skill.path !== undefined && !String(skill.path).trim())) continue;
    ordered.push({
      kind: "skill",
      kindOrder: 0,
      item: skill,
      index,
      order: Number.isFinite(skill._order) ? skill._order : null,
      offset: Math.min(body.length, Math.max(0, Number.isFinite(skill._offset) ? skill._offset : 0))
    });
  }
  for (const [index, mention] of (fileMentions || []).entries()) {
    const normalizedPath = normalizeFileMentionPath(mention?.path || "");
    if (!normalizedPath) continue;
    ordered.push({
      kind: "fileMention",
      kindOrder: 1,
      item: { ...mention, path: normalizedPath, isDir: mention?.isDir === true || mention?.isDirHint === true },
      index,
      order: Number.isFinite(mention?._order) ? mention._order : null,
      offset: Math.min(body.length, Math.max(0, Number.isFinite(mention?._offset) ? mention._offset : 0))
    });
  }
  for (const [index, quote] of (inlineQuotes || []).entries()) {
    if (!quote || typeof isInlineQuoteCandidate !== "function" || !isInlineQuoteCandidate(quote)) continue;
    ordered.push({
      kind: "inlineQuote",
      kindOrder: 2,
      item: quote,
      index,
      order: Number.isFinite(quote?._order) ? quote._order : null,
      offset: Math.min(body.length, Math.max(0, Number.isFinite(quote?._offset) ? quote._offset : 0))
    });
  }
  ordered.sort((left, right) => {
    if (left.offset !== right.offset) return left.offset - right.offset;
    if (left.order != null && right.order != null) {
      if (left.order !== right.order) return left.order - right.order;
    } else if (left.kindOrder !== right.kindOrder) {
      return left.kindOrder - right.kindOrder;
    }
    if (left.kindOrder !== right.kindOrder) return left.kindOrder - right.kindOrder;
    return left.index - right.index;
  });
  const countCodePoints = value => [...String(value || "")].length;
  let result = "", cursor = 0, resultCodePoints = 0, prevAtomEndOffset = -1, prevAtomKind = "";
  const rawInlineRanges = [];
  const rawFileMentionRanges = [];
  const appendSegment = segment => {
    if (!segment) return;
    result += segment;
    resultCodePoints += countCodePoints(segment);
  };
  for (const entry of ordered) {
    const { offset } = entry;
    const between = body.slice(cursor, offset);
    if (between) {
      appendSegment(between);
      prevAtomKind = "";
    }
    if (entry.kind === "inlineQuote") {
      const token = typeof formatInlineQuoteToken === "function" ? formatInlineQuoteToken(entry.item) : "";
      if (!token) {
        cursor = offset;
        continue;
      }
      const isCornerQuote = token.startsWith("「") && token.endsWith("」");
      const prevChar = result ? result[result.length - 1] : "";
      const nextChar = offset < body.length ? body[offset] : "";
      // 若紧接在 @file / $skill 之后，必须补 1 个空格避免中文直角引号粘连进前序路径或技能词界；
      // 代码反引号与双引号在紧邻字母/数字/汉字/反引号/双引号时补空格保持 CommonMark 清晰边界；
      // 普通中文 `「...」` 在正文文字间保持自然紧贴不强加空格。
      if (result && !/\s$/.test(result) && (
        (prevAtomEndOffset === offset && (prevAtomKind === "skill" || prevAtomKind === "fileMention"))
        || (!isCornerQuote && prevChar && /[\p{L}\p{N}_`"]/u.test(prevChar))
      )) {
        appendSegment(" ");
      }
      const startCp = resultCodePoints;
      appendSegment(token);
      const endCp = resultCodePoints;
      rawInlineRanges.push({ quote: entry.item, rawStart: startCp, rawEnd: endCp });
      // 直角引号「...」紧邻手打 `@path` 时同样补 1 个空格（`」` 不在允许左边界集合内），避免前后端失配；
      // 代码反引号与双引号紧邻字母/数字/汉字/反引号/双引号/@ 时同样补空格保持词界清晰。
      if (nextChar && (nextChar === "@" || (!isCornerQuote && /[\p{L}\p{N}_`"]/u.test(nextChar)))) {
        appendSegment(" ");
      }
      prevAtomEndOffset = offset;
      prevAtomKind = "inlineQuote";
    } else {
      if (result && !/\s$/.test(result)) appendSegment(" ");
      if (entry.kind === "fileMention") {
        const mentionStart = result.length;
        const mentionStartCp = resultCodePoints;
        appendSegment(formatFileMentionToken(entry.item.path, entry.item.isDir));
        const mentionEnd = result.length;
        const mentionEndCp = resultCodePoints;
        if (Array.isArray(fileMentionRangeSink)) {
          rawFileMentionRanges.push({
            item: entry.item,
            sourceIndex: entry.index,
            rawStart: mentionStart,
            rawEnd: mentionEnd,
            rawStartCp: mentionStartCp,
            rawEndCp: mentionEndCp
          });
        }
      } else {
        const skill = entry.item;
        // 用户要求全实例统一行内 Skill 标签，同时保持后端原生协议：
        // Claude / Antigravity 命令型 Skill 序列化为原生 `/command`，Codex 文件型 Skill 保留 `$name` / `[$name](path)`。
        const rawPath = String(skill.path || "").trim();
        const cmdBackend = typeof commandSkillBackendFromPath === "function"
          ? commandSkillBackendFromPath(rawPath)
          : (rawPath.startsWith("claude-skill:") ? "claude" : rawPath.startsWith("antigravity-skill:") ? "antigravity" : "");
        if (cmdBackend || skill.backend === "claude" || skill.backend === "antigravity") {
          appendSegment(`/${skill.command || skill.name}`);
        } else {
          appendSegment(goalMode ? `[$${skill.name}](${skill.path})` : `$${skill.name}`);
        }
      }
      if (offset < body.length && !/\s/.test(body[offset])) appendSegment(" ");
      prevAtomEndOffset = offset;
      prevAtomKind = entry.kind;
    }
    cursor = offset;
  }
  appendSegment(body.slice(cursor));
  const trimmedStart = result.trimStart();
  const leadingTrimmed = resultCodePoints - countCodePoints(trimmedStart);
  const leadingTrimmedUtf16 = result.length - trimmedStart.length;
  const prompt = trimmedStart.trimEnd();
  if (Array.isArray(inlineRangeSink) && rawInlineRanges.length) {
    for (const { quote, rawStart, rawEnd } of rawInlineRanges) {
      inlineRangeSink.push({
        ...quote,
        placement: "inline",
        promptRange: [rawStart - leadingTrimmed, rawEnd - leadingTrimmed]
      });
    }
  }
  if (Array.isArray(fileMentionRangeSink) && rawFileMentionRanges.length) {
    for (const { item, sourceIndex, rawStart, rawEnd, rawStartCp, rawEndCp } of rawFileMentionRanges) {
      fileMentionRangeSink.push({
        item,
        sourceIndex,
        start: Math.max(0, rawStart - leadingTrimmedUtf16),
        end: Math.max(0, rawEnd - leadingTrimmedUtf16),
        promptRange: [
          Math.max(0, rawStartCp - leadingTrimmed),
          Math.max(0, rawEndCp - leadingTrimmed)
        ]
      });
    }
  }
  return prompt;
}

export function serializeComposerPromptParts(
  text = getMainPaneRef("prompt")?.value || "",
  skills = readMainComposerState().selectedSkills,
  goalMode = false,
  fileMentions = [],
  inlineQuotes = []
) {
  const inlineQuotesWithRanges = [];
  const fileMentionsWithRanges = [];
  const prompt = composerPrompt(text, skills, goalMode, fileMentions, inlineQuotes, inlineQuotesWithRanges, fileMentionsWithRanges);
  return { prompt, inlineQuotesWithRanges, fileMentionsWithRanges };
}

let editorHeightCacheEpoch = 0;

/** 字号或字体配置变化后递增缓存代次，让下一次空输入框重算 minHeight。 */
export function invalidateEditorHeightCache() {
  editorHeightCacheEpoch += 1;
}

export function resizeEditorInput(input, { followEnd = false } = {}) {
  if (!input?.isConnected) return;
  // 用户要求问答/审核弹窗展开时输入区收紧为两行紧凑态（编辑区固定单行 24px + 下方原有按钮行）；
  // 处于紧凑态时不写死内联高度，交由 CSS 精准控制并在展开恢复 80px 时保留 240ms 平滑高度过渡，同时归零滚动位置露出第一行草稿。
  if (input.closest?.(".composer.is-compact-for-approval")) {
    input._approvalTransitioning = false;
    input._emptyHeightEpoch = -1;
    input._emptyMinHeight = 0;
    input.style.height = "";
    input.style.overflowY = "hidden";
    input.scrollTop = 0;
    return;
  }
  // 从两行紧凑态向 80px+ 展开的 240ms CSS 过渡期间，被动 ResizeObserver/刷新不得写 height=auto 打断过渡；
  // 仅当用户主动输入（followEnd）时立刻解除过渡锁并实时跟手重算。
  if (input._approvalTransitioning) {
    if (!followEnd) return;
    input._approvalTransitioning = false;
  }
  const rawValue = String(input.value ?? "");
  const hasInlineChip = Boolean(
    input.querySelector?.(".inline-skill,.inline-file,.inline-quote,.inline-goal,.inline-scheduled")
  );
  // 真正空输入框（无正文且无行内原子芯片）且命中同代次缓存时早退，避免冷启动期间 6-8 次 updateComposer() 连续触发强制同步回流。
  if (!rawValue && !hasInlineChip && !followEnd && input._emptyHeightEpoch === editorHeightCacheEpoch
      && Number.isFinite(input._emptyMinHeight) && input._emptyMinHeight > 0
      && input.style.height === `${input._emptyMinHeight}px`
      && input.style.overflowY === "hidden") {
    return;
  }
  const scrollTop = input.scrollTop;
  const followCaret = followEnd && document.activeElement === input && input.selectionStart === input.selectionEnd
    && input.selectionEnd === rawValue.length;
  input.style.height = "auto";
  const style = getComputedStyle(input);
  const minHeight = parseFloat(style.minHeight);
  const contentHeight = Math.max(minHeight, input.scrollHeight);
  const maxHeight = parseFloat(style.maxHeight);
  const targetHeight = Math.min(maxHeight, contentHeight);
  input.style.height = `${targetHeight}px`;
  input.style.overflowY = contentHeight > maxHeight ? "auto" : "hidden";
  if (!rawValue && !hasInlineChip && Number.isFinite(minHeight) && targetHeight === minHeight) {
    input._emptyHeightEpoch = editorHeightCacheEpoch;
    input._emptyMinHeight = minHeight;
  }
  if (contentHeight <= maxHeight) input.scrollTop = 0;
  // 用户要求手动滚动不被末尾光标拉回；仅实际输入或切换会话后的一次末尾定位请求跟随，普通刷新、撤销及其他草稿恢复保留阅读位置。
  // height=auto 的测量可能重置滚动位置，主输入框与历史消息编辑框都须在重算后恢复。
  else input.scrollTop = followCaret ? input.scrollHeight : scrollTop;
}

export function resizeComposerInput(options) {
  resizeEditorInput(getMainPaneRef("prompt"), options);
}

// 参考 Codex App clipboardSerializer / clipboardTextSerializer：
// 挂载 ProseMirror 视图时直接从规范 AST Slice 序列化（零 DOM Range 碎片与半选/擦边风险）；
// 非 ProseMirror 节点回退 ui/clipboard.js 的 serializeRichSkillSelection。
export function serializePromptSelectionForClipboard(prompt = getMainPaneRef("prompt"), rangeOverride = null, options = {}) {
  if (!prompt?.isConnected) return null;
  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) {
    const pmRange = resolvePmDocRange(prompt, rangeOverride, { requireNonCollapsed: true });
    if (!pmRange) return null;
    return serializePmRangeForClipboard(ctrl.view.state.doc, pmRange.from, pmRange.to, options);
  }
  if (typeof serializeRichSkillSelection !== "function") return null;
  const range = resolvePromptSelectionRange(prompt, rangeOverride, { requireNonCollapsed: true });
  return range ? serializeRichSkillSelection(range) : null;
}

// 编辑器焦点单一仲裁门面（架构边界：所有业务模块聚焦 .prompt-editor 必须经由此入口并显式声明意图，禁止裸调 prompt.focus()）：
// - intent: "user-edit"（用户主动点击输入区、编辑排队/定时消息、恢复草稿、右键剪切/粘贴、拖拽入框、菜单选择、定时弹窗确认）：
//     若当前面板存在展开态审批/问答卡（card）将输入区压紧为两行，先统一将 card -> composer-focus 恢复 80px 编辑区（保留 manual-collapse），再聚焦；
// - intent: "passive-restore"（默认；切会话、侧边打开、前台切回、异步提示词优化/撤销放回、取消弹窗、分支切入或退出历史编辑）：
//     凡输入区处于审批紧凑态（.composer.is-compact-for-approval），直接静默拒焦，避免光标塞进 24px 截断框或误压扁审批卡。
export function focusPromptEditor(prompt = getMainPaneRef("prompt"), {
  intent = "passive-restore",
  preventScroll = true,
  selection = null,
  selectEnd = false,
  syncPmSelection = false,
  resize = false,
  requireFocusGuard = true,
  requireActiveAfterFocus = false,
  canTakeFocus = null,
} = {}) {
  if (!prompt || prompt.isConnected === false || prompt.disabled) return false;
  const openDialog = typeof document !== "undefined" ? document.querySelector?.("dialog[open]") : null;
  if (prompt.closest?.("[hidden],[inert]") || openDialog) return false;
  if (requireFocusGuard) {
    const allowed = typeof canTakeFocus === "function"
      ? canTakeFocus(prompt)
      : (typeof canMainPaneTakeFocus === "function" ? canMainPaneTakeFocus(prompt) : true);
    if (!allowed) return false;
  }
  const approvalArea = prompt.closest?.(".composer-area")?.querySelector?.(".approval-area") || null;
  if (intent === "user-edit") {
    if (approvalArea && typeof expandComposerForApprovalEditing === "function") {
      expandComposerForApprovalEditing(approvalArea);
    }
  } else if (prompt.closest?.(".composer.is-compact-for-approval")) {
    return false;
  }
  // 二次校验：若受只读/隐藏等约束仍处于紧凑态，绝不把焦点塞入单行截断框
  if (prompt.closest?.(".composer.is-compact-for-approval")) return false;
  const ctrl = typeof getPromptPmView === "function" ? getPromptPmView(prompt) : null;
  const hasActivePm = Boolean(ctrl && !ctrl.view?.isDestroyed);
  const wasFocused = typeof document !== "undefined" && document.activeElement === prompt;
  // 用户要求（2026-12-09）：引用文件/短文本插入芯片后，焦点与可见光标必须准确落在插入芯片之后（末尾）；
  // 失焦期间 ProseMirror.dispatch() 不会写回浏览器 DOM Selection，DOM 光标可能仍停留在编辑框内、
  // 紧贴新芯片左侧的陈旧位置。聚焦前先快照权威 ProseMirror 选区，聚焦后再经 view.focus() 强制 domSel.sync()。
  const expectedPmFrom = hasActivePm ? ctrl.view.state.selection.from : null;
  const expectedPmTo = hasActivePm ? ctrl.view.state.selection.to : null;
  prompt._authorizedEditFocusAt = intent === "user-edit" ? Date.now() : 0;
  prompt.focus({ preventScroll });
  if (requireActiveAfterFocus && typeof document !== "undefined" && document.activeElement !== prompt) return false;
  if (selection && Number.isFinite(selection.start)) {
    const end = Number.isFinite(selection.end) ? selection.end : selection.start;
    const afterSkills = selection.afterSkills !== undefined ? selection.afterSkills : selection;
    setPromptSelection(prompt, selection.start, end, afterSkills);
  } else if (selectEnd) {
    const len = (typeof prompt.value === "string" ? prompt.value : promptPlainText(prompt)).length;
    setPromptSelection(prompt, len, len, true);
  } else if (hasActivePm && typeof document !== "undefined" && document.activeElement === prompt) {
    const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
    const hasDomCaretInside = Boolean(
      sel && sel.rangeCount > 0 && sel.anchorNode && prompt.contains?.(sel.anchorNode)
    );
    if (!wasFocused || !hasDomCaretInside || syncPmSelection) {
      const curSel = ctrl.view.state.selection;
      if (Number.isInteger(expectedPmFrom) && Number.isInteger(expectedPmTo)
          && (curSel.from !== expectedPmFrom || curSel.to !== expectedPmTo)) {
        const doc = ctrl.view.state.doc;
        const safeFrom = clampInlinePos(doc, expectedPmFrom, 1);
        const safeTo = expectedPmTo === expectedPmFrom ? safeFrom : clampInlinePos(doc, expectedPmTo, -1);
        ctrl.view.updateState(ctrl.view.state.apply(
          ctrl.view.state.tr
            .setSelection(TextSelection.create(doc, safeFrom, Math.max(safeFrom, safeTo)))
            .setMeta("addToHistory", false)
            .setMeta("elvesSyncSource", "silent")
        ));
      }
      if (typeof ctrl.view.focus === "function") ctrl.view.focus();
    }
  }
  if (resize) resizeEditorInput(prompt, { followEnd: true });
  return true;
}

// 审批/问答状态机主动移出编辑器焦点时统一调用此入口：
// 标记程序性失焦，防止 page-lifecycle.js 的 focusout 监听把审批踢焦误记为后台焦点快照并在切回窗口后抢焦/误压扁卡片。
export function blurPromptForApproval(prompt) {
  if (!prompt || (typeof document !== "undefined" && document.activeElement !== prompt)) return false;
  prompt._approvalBlurring = true;
  try {
    prompt.blur();
  } finally {
    prompt._approvalBlurring = false;
  }
  return true;
}
