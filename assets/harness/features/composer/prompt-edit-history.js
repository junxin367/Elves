// 输入框装配：挂载纯 ProseMirror 编辑内核与 prosemirror-history，并将 value / selection / setRangeText / editHistory 桥接到统一接口。

import { TextSelection } from "../../vendor/prosemirror.esm.js";
import { session } from "../../core/state.js";
import { draftKey } from "./drafts.js";
import {
  clampInlinePos,
  destroyProseMirrorPrompt,
  getPromptPmView,
  mountProseMirrorPrompt,
  promptPlainText,
  promptSelection,
  replacePromptRange,
  resolvePromptSelectionRange,
  writePromptContent,
} from "./prompt-editor.js";
import { setSelectedGoal } from "../goal/state.js";
import { setSelectedScheduledAt } from "./scheduled-state.js";
import { editingQueuedMessage } from "../queue/state.js";
import { privateInputScope } from "../session/capabilities.js";

export function resetPromptHistoryForScope(prompt, currentOwner, nextOwner, { force = false } = {}) {
  if (!force && currentOwner === nextOwner) return currentOwner;
  const ctrl = getPromptPmView(prompt);
  if (ctrl && !ctrl.view.isDestroyed) {
    ctrl.resetState(ctrl.view.state.doc, { silent: true });
  }
  return nextOwner;
}

function createProseMirrorHistoryBridge(prompt, getScope) {
  let owner = getScope();
  return {
    begin(_type = "replace", _scheduleCommit = true) {
      owner = resetPromptHistoryForScope(prompt, owner, getScope());
    },
    commit() {
      owner = resetPromptHistoryForScope(prompt, owner, getScope());
      const ctrl = getPromptPmView(prompt);
      if (ctrl && !ctrl.view.isDestroyed) ctrl.closeHistoryGroup();
    },
    reset() {
      owner = resetPromptHistoryForScope(prompt, owner, getScope(), { force: true });
    },
    undo() {
      owner = resetPromptHistoryForScope(prompt, owner, getScope());
      const ctrl = getPromptPmView(prompt);
      return ctrl ? ctrl.undo() : false;
    },
    redo() {
      owner = resetPromptHistoryForScope(prompt, owner, getScope());
      const ctrl = getPromptPmView(prompt);
      return ctrl ? ctrl.redo() : false;
    },
    startComposition() {
      owner = resetPromptHistoryForScope(prompt, owner, getScope());
      const ctrl = getPromptPmView(prompt);
      if (ctrl) ctrl.setComposing(true);
    },
    endComposition() {
      const ctrl = getPromptPmView(prompt);
      if (ctrl) ctrl.setComposing(false);
    },
    get composing() {
      const ctrl = getPromptPmView(prompt);
      return ctrl ? ctrl.isComposing() : false;
    },
  };
}

export function configurePromptEditor(prompt, editorState = null) {
  if (editorState) prompt._editorState = editorState;
  const setGoal = value => (editorState ? editorState.setSelectedGoal(value) : setSelectedGoal(value));
  const setScheduled = value => (editorState ? editorState.setSelectedScheduledAt(value) : setSelectedScheduledAt(value));

  // 仅在具备完整浏览器 DOM 能力的节点上挂载真实 ProseMirror EditorView；纯逻辑单测中的无 DOM 对象安全跳过。
  if (typeof document !== "undefined" && typeof prompt?.appendChild === "function" && prompt.nodeType === 1) {
    mountProseMirrorPrompt(prompt, editorState?.pmHooks || {});
  }

  Object.defineProperties(prompt, {
    value: {
      configurable: true,
      get: () => promptPlainText(prompt),
      set: value => {
        setGoal(null);
        setScheduled(null);
        // 载入其他草稿或发送后清空均建立全新 EditorState 基线，不能用撤销找回上一会话或已发送的内容。
        writePromptContent(prompt, String(value ?? ""), [], false, null, { resetHistory: true });
      },
    },
    selectionStart: { configurable: true, get: () => promptSelection(prompt).start },
    selectionEnd: { configurable: true, get: () => promptSelection(prompt).end },
    placeholder: {
      configurable: true,
      get: () => prompt.dataset.placeholder || "",
      set: value => {
        const next = String(value ?? "");
        if (next === (prompt.dataset.placeholder || "") && prompt.getAttribute("aria-placeholder") === next) return;
        prompt.dataset.placeholder = next;
        prompt.setAttribute("aria-placeholder", next);
        getPromptPmView(prompt)?.refreshDecorations();
      },
    },
    disabled: {
      configurable: true,
      get: () => {
        const ctrl = getPromptPmView(prompt);
        return ctrl ? ctrl.getDisabled() : prompt.getAttribute("contenteditable") !== "true";
      },
      set: value => {
        const disabled = !!value;
        const ctrl = getPromptPmView(prompt);
        if (ctrl) {
          ctrl.setDisabled(disabled);
        } else {
          prompt.setAttribute("contenteditable", String(!disabled));
          prompt.setAttribute("aria-disabled", String(disabled));
          prompt.tabIndex = disabled ? -1 : 0;
          if (disabled && document.activeElement === prompt) prompt.blur();
        }
      },
    },
  });

  prompt.setRangeText = (replacement, start = prompt.selectionStart, end = prompt.selectionEnd, mode = "preserve", options = {}) =>
    replacePromptRange(prompt, replacement, start, end, mode, options);

  prompt.editHistory = createProseMirrorHistoryBridge(
    prompt,
    editorState?.getScope || (() => JSON.stringify([privateInputScope(session), draftKey(), editingQueuedMessage?.editId || null])),
  );
  prompt.captureSelectionRange = () => resolvePromptSelectionRange(prompt);
  prompt.selectAllContent = () => {
    const ctrl = getPromptPmView(prompt);
    if (!ctrl || ctrl.view.isDestroyed) return false;
    const { doc } = ctrl.view.state;
    const from = clampInlinePos(doc, 1, 1);
    const to = Math.max(from, clampInlinePos(doc, Math.max(1, doc.content.size - 1), -1));
    const sel = TextSelection.create(doc, from, to);
    ctrl.view.dispatch(ctrl.view.state.tr.setSelection(sel).setMeta("addToHistory", false).setMeta("elvesSyncSource", "silent"));
    return true;
  };
  prompt.destroyEditor = () => destroyProseMirrorPrompt(prompt);
  prompt.placeholder = prompt.dataset.placeholder;
  prompt.disabled = false;
}
